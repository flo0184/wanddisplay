ARG BUILD_FROM
FROM $BUILD_FROM
ARG BUILD_ARCH

# Node.js für den Dashboard-Server, ffmpeg für Kamerabilder und Live-Video
RUN apk add --no-cache nodejs ffmpeg tzdata

# go2rtc 1.9.15 (MIT-Lizenz) für schnelle Kamera-Streams per WebRTC.
# Für amd64 liegt es dem Add-on bei, sonst wird es von GitHub geladen; die Prüfsumme muss stimmen.
COPY go2rtc /tmp/go2rtc
RUN set -e; \
    case "${BUILD_ARCH}" in \
      amd64)   A=amd64; SUM=20b46c6910734cb05ecefb234066f36868ff19b42ba1418a7a32e13a3e035712 ;; \
      aarch64) A=arm64; SUM=af416f22b21a24ab83b8d78642190b4932ae695b4e386853f11d1b0319781763 ;; \
      *) echo "go2rtc: Architektur ${BUILD_ARCH} wird nicht unterstützt"; exit 1 ;; \
    esac; \
    if [ -f "/tmp/go2rtc/go2rtc_linux_${A}" ]; then cp "/tmp/go2rtc/go2rtc_linux_${A}" /usr/local/bin/go2rtc; \
    else (curl -fsSL -o /usr/local/bin/go2rtc "https://github.com/AlexxIT/go2rtc/releases/download/v1.9.15/go2rtc_linux_${A}" \
          || wget -q -O /usr/local/bin/go2rtc "https://github.com/AlexxIT/go2rtc/releases/download/v1.9.15/go2rtc_linux_${A}"); fi; \
    echo "${SUM}  /usr/local/bin/go2rtc" | sha256sum -c -; \
    chmod +x /usr/local/bin/go2rtc; \
    mkdir -p /usr/share/doc/go2rtc; cp /tmp/go2rtc/LIZENZ-go2rtc.txt /usr/share/doc/go2rtc/; \
    rm -rf /tmp/go2rtc

COPY app /app
COPY run.sh /
RUN chmod a+x /run.sh

CMD [ "/run.sh" ]
