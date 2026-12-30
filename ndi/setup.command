#!/bin/bash
# One-time setup for start.command on a Mac (Apple Silicon or Intel), without Homebrew:
#   GStreamer  the GStreamer project's own packages from PyPI, kept in ./gst
#   NDI        the NDI library, with NDI's installer
#   go2rtc     kept next to this file
# Safe to run again: whatever is already there is kept. Written for the bash 3.2 that macOS ships.

GST_VERSION=1.28.10
GO2RTC_VERSION=1.11.0
NDI_PKG=https://downloads.ndi.tv/SDK/NDI_SDK_Mac/libNDI_for_Mac.pkg
# overridable, to try the script away from a Mac
PY=${PY:-/usr/bin/python3}
NDI_LIB=${NDI_LIB:-/usr/local/lib/libndi.dylib}

cd "$(dirname "$0")" || exit 1
HERE=$PWD

say() { printf '%s\n' "$*"; }
die() { say "!! $*"; exit 1; }

[ "$(uname -s)" = Darwin ] || die "สคริปต์ติดตั้งนี้ใช้บน Mac เท่านั้น"

# can the GStreamer set up here read NDI?
have_gst() { [ -f gst-env.sh ] && (. ./gst-env.sh && gst-inspect-1.0 ndisrc > /dev/null 2>&1); }

say "1/3 GStreamer (การเช็คครั้งแรกอาจใช้หลายนาที อย่ากด Ctrl+C)"
if ! have_gst; then
  "$PY" -c '' 2>/dev/null || die "ต้องมี Command Line Tools ก่อน รัน:  xcode-select --install  แล้วรันคำสั่งติดตั้งอีกครั้ง"
  say "ดาวน์โหลด GStreamer ประมาณ 300 MB..."
  "$PY" -m pip install --disable-pip-version-check --upgrade --target "$HERE/gst" \
    "gstreamer-cli==$GST_VERSION" "gstreamer-plugins==$GST_VERSION" || die "ดาวน์โหลด GStreamer ไม่สำเร็จ"
  # The package's own gst-launch is a Python wrapper that cannot run in the background and
  # leaves the real program behind when stopped: start.command calls the programs itself.
  PYTHONPATH="$HERE/gst" "$PY" - > gst-env.sh <<'PY' || die "ตั้งค่า GStreamer ไม่สำเร็จ"
import shlex
from gstreamer_libs import gstreamer_env
from gstreamer_cli import environment as cli

for k, v in gstreamer_env()[0].items():
    if k.startswith(('GST_', 'GI_', 'XDG_')):
        print('export %s=%s' % (k, shlex.quote(v)))
print('export PATH=%s:"$PATH"' % shlex.quote(cli['PATH']))
PY
  say "เช็ค GStreamer..."
  have_gst || die "ติดตั้งแล้ว แต่ GStreamer ยังอ่าน NDI ไม่ได้"
fi
say "   พร้อม"

say "2/3 ตัวรับ NDI"
if [ ! -e "$NDI_LIB" ]; then
  work=$(mktemp -d) && curl -fL "$NDI_PKG" -o "$work/libNDI.pkg" || die "ดาวน์โหลดตัวรับ NDI ไม่สำเร็จ"
  open "$work/libNDI.pkg"
  read -r -p "หน้าต่างติดตั้งเปิดขึ้นแล้ว กดติดตั้งจนจบ จากนั้นกลับมากด Enter ที่นี่ " _
  [ -e "$NDI_LIB" ] || die "ยังไม่พบตัวรับ NDI ติดตั้งให้จบ แล้วรันคำสั่งติดตั้งอีกครั้ง"
fi
say "   พร้อม"

say "3/3 go2rtc"
if [ ! -x go2rtc ]; then
  arch=amd64
  [ "$(uname -m)" = arm64 ] && arch=arm64
  # the releases are go2rtc_darwin_*.tar.gz: whatever the file inside is called, keep it as go2rtc
  work=$(mktemp -d) &&
    curl -fL "https://github.com/AlexxIT/go2rtc/releases/download/v$GO2RTC_VERSION/go2rtc_darwin_$arch.tar.gz" -o "$work/go2rtc.tgz" &&
    tar -xzf "$work/go2rtc.tgz" -C "$work" &&
    found=$(find "$work" -type f -name 'go2rtc*' ! -name '*.tgz' | head -n 1) &&
    mv "$found" go2rtc && chmod +x go2rtc && rm -rf "$work" || die "ดาวน์โหลด go2rtc ไม่สำเร็จ"
fi
say "   พร้อม"

say ""
say "ติดตั้งครบแล้ว ต่อไปรันกล้องด้วยคำสั่งในข้อ 2 ของหน้าคู่มือ"
