#!/bin/bash
# Reads NDI cameras on the network and hands them to SGT Backstage through go2rtc.
#   bash start.command 192.168.1.21 192.168.1.22        (one address per camera)
# setup.command installs what this needs; ndi.html gives both commands. In the web app add each
# camera from "+" > IP (URL):  rtsp://127.0.0.1:8554/cam1 , cam2 , ...
#
# Each camera is received by GStreamer, encoded to H.264 and pushed into go2rtc on this
# computer. Written for the bash 3.2 that macOS ships.

CAMERAS=("$@")

RELAY=http://127.0.0.1:1984/

cd "$(dirname "$0")" || exit 1
HERE=$PWD
OS=$(uname -s)
# the GStreamer that setup.command downloaded
[ -f gst-env.sh ] && . ./gst-env.sh

say() { printf '%s\n' "$*"; }
die() { say "!! $*"; [ -t 0 ] && read -r -p "กด Enter เพื่อปิด" _; exit 1; }
SETUP="ยังติดตั้งไม่ครบ รันคำสั่งติดตั้งในข้อ 1 ของหน้าคู่มือก่อน"

[ $# -gt 0 ] || die "ใส่ IP ของกล้องด้วย เช่น:  bash start.command 192.168.1.21 192.168.1.22"

command -v gst-launch-1.0 >/dev/null || die "$SETUP (ไม่พบ GStreamer)"

# NDI_TEST=1 sends test pictures instead of the cameras, to check everything after NDI
if [ -z "$NDI_TEST" ]; then
  # the NDI library itself, which GStreamer's plugin loads when it starts
  if [ "$OS" = Darwin ]; then
    [ -e /usr/local/lib/libndi.dylib ] || die "$SETUP (ไม่พบตัวรับ NDI)"
    export NDI_RUNTIME_DIR_V6=/usr/local/lib
  fi
  gst-inspect-1.0 ndisrc >/dev/null 2>&1 || die "$SETUP (GStreamer อ่าน NDI ไม่ได้)"
fi

# go2rtc: next to this file, where earlier instructions put it, or on the PATH
GO2RTC=
for g in "$HERE/go2rtc" "$HOME/go2rtc/go2rtc" "$(command -v go2rtc)"; do
  [ -f "$g" ] && [ -x "$g" ] && { GO2RTC=$g; break; }
done
[ -n "$GO2RTC" ] || die "$SETUP (ไม่พบ go2rtc)"

curl -s -o /dev/null -m 2 "$RELAY" && die "มี go2rtc เปิดอยู่แล้ว ปิดหน้าต่างเดิมก่อน แล้วเปิดใหม่"

# the settings, plus one empty stream per camera for its pictures to be pushed into
CONFIG=$HERE/go2rtc.run.yaml
{
  cat "$HERE/go2rtc.yaml"
  echo "streams:"
  for i in "${!CAMERAS[@]}"; do echo "  cam$((i + 1)):"; done
} > "$CONFIG" || die "เขียนไฟล์ตั้งค่าไม่ได้"

PIDS=()
cleanup() {
  trap - EXIT INT TERM HUP
  [ ${#PIDS[@]} -gt 0 ] && kill "${PIDS[@]}" 2>/dev/null
  wait 2>/dev/null
  exit 0
}
trap cleanup EXIT INT TERM HUP

"$GO2RTC" -config "$CONFIG" &
PIDS+=($!)
for _ in 1 2 3 4 5 6 7 8 9 10; do
  curl -s -o /dev/null -m 1 "$RELAY" && break
  sleep 1
done
curl -s -o /dev/null -m 1 "$RELAY" || die "go2rtc เปิดไม่ขึ้น"

# hardware encoder on a Mac, software elsewhere; a key frame every second so a picture starts fast
if gst-inspect-1.0 vtenc_h264 >/dev/null 2>&1; then
  ENCODE=(vtenc_h264 realtime=true allow-frame-reordering=false max-keyframe-interval=30 bitrate=8000)
else
  ENCODE=(x264enc tune=zerolatency speed-preset=veryfast key-int-max=30 bitrate=8000 '!' video/x-h264,profile=main)
fi

# what NDI announces on this network, to find the port each camera sends on
FOUND=
if [ -z "$NDI_TEST" ]; then
  say "ค้นหากล้อง NDI..."
  list=$(mktemp)
  gst-device-monitor-1.0 -f Source/Network > "$list" 2>&1 &
  monitor=$!
  sleep 6
  kill "$monitor" 2>/dev/null
  FOUND=$(cat "$list")
  rm -f "$list"
fi

# camera N IP: keeps one camera coming, and starts again if it drops
camera() {
  local n=$1 ip=$2 child= address source sound=()
  trap '[ -n "$child" ] && kill "$child" 2>/dev/null && wait "$child" 2>/dev/null; exit 0' TERM INT HUP
  if [ -n "$NDI_TEST" ]; then
    source=(videotestsrc is-live=true pattern=$((n - 1)) '!' video/x-raw,width=640,height=360,framerate=25/1)
  else
    address=$(printf '%s\n' "$FOUND" | grep -o "${ip//./\\.}:[0-9][0-9]*" | head -1)
    if [ -z "$address" ]; then
      address=$ip:5961
      say "cam$n: ไม่พบ $ip ในรายการที่ค้นเจอ จะลองที่ $address"
    fi
    source=(ndisrc url-address="$address" timeout=5000 '!' ndisrcdemux name=d d.video)
    # sound is thrown away, but must go somewhere: a camera whose first packet is sound
    # would otherwise stop the whole line with "not-linked"
    sound=(d.audio '!' queue '!' fakesink async=false sync=false)
  fi
  while true; do
    say "cam$n ($ip): กำลังต่อ  ->  rtsp://127.0.0.1:8554/cam$n"
    gst-launch-1.0 -q "${source[@]}" '!' queue max-size-buffers=3 leaky=downstream '!' videoconvert '!' \
      "${ENCODE[@]}" '!' h264parse config-interval=-1 '!' \
      rtspclientsink location="rtsp://127.0.0.1:8554/cam$n" protocols=tcp ${sound[@]+"${sound[@]}"} &
    child=$!
    wait "$child"
    say "cam$n ($ip): ภาพหยุด จะลองใหม่ใน 3 วินาที"
    sleep 3
  done
}

for i in "${!CAMERAS[@]}"; do
  camera $((i + 1)) "${CAMERAS[$i]}" &
  PIDS+=($!)
done

say ""
say "เปิดหน้าต่างนี้ค้างไว้ ปิดหน้าต่าง หรือกด Ctrl+C เพื่อหยุด"
say "ถ้าไม่ขึ้นคำว่า ภาพหยุด ภายในครึ่งนาที แปลว่าได้ภาพแล้ว"
wait
