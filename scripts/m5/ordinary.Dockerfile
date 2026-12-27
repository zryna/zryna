# Only the reviewed ordinary fixture runs here. The prefix still observes the runner.
FROM ubuntu:noble-20260930.1@sha256:a2d43bffc46670d7108bb3c0468c67c5557c4c92e83e1e34cbff1322ad1b94dc

# Use the public HTTPS roots during the build only. Keep apt signature and hash checks.
RUN --mount=type=secret,id=roots,required=true,mode=0444 <<'PREPARE'
set -eu
export LC_ALL=C
for suite in noble noble-updates noble-security; do
    echo "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20261008T000000Z/ $suite main"
done > /etc/apt/fixture.list
apt_fixture() {
    apt-get -o Dir::Etc::sourcelist=/etc/apt/fixture.list \
        -o Dir::Etc::sourceparts=- -o Acquire::https::CaInfo=/run/secrets/roots \
        -o Acquire::Languages=none -o Acquire::Retries=2 -o APT::Update::Error-Mode=any "$@"
}
phase() {
    echo "Ordinary fixture $1 took $(($(date +%s) - start))s"
    start=$(date +%s)
}
start=$(date +%s)
apt_fixture update
phase indexes

# Resolve from signed indexes. Pin every URI, destination, length and SHA-256
# before handing the four fields of each record to a download worker.
set -- gcc binutils libc6-dev python3 git
apt_fixture --print-uris -qq -o Acquire::ForceHash=SHA256 --download-only \
    install -y --no-install-recommends "$@" > /tmp/ordinary.uris
sort /tmp/ordinary.uris > /tmp/ordinary.plan
echo '71c4a84b2df8a41a4f1a44559e2bc155cb2bf253c77be13f27358a4295285790  /tmp/ordinary.plan' | sha256sum -c -
phase resolution

cd /var/cache/apt/archives
chown _apt partial
xargs -r -P 4 -n 4 sh -ec '
    /usr/lib/apt/apt-helper -o Acquire::https::CaInfo=/run/secrets/roots \
        -o Acquire::Retries=2 download-file "$1" "partial/$2" "$4"
' fetch < /tmp/ordinary.plan
phase transfer
# Verify the entire set again before allowing any package to be installed.
awk '{sub(/^SHA256:/, "", $4); print $4 "  partial/" $2}' /tmp/ordinary.plan > /tmp/ordinary.sums
sha256sum -c /tmp/ordinary.sums
mv partial/*.deb .
DEBIAN_FRONTEND=noninteractive apt_fixture --no-download install -y --no-install-recommends "$@"
phase installation
dpkg-query -W gcc-13-x86-64-linux-gnu binutils-x86-64-linux-gnu libc6-dev libc6 \
    libasan8 libubsan1 libgcc-s1 libgcc-13-dev
rm /tmp/ordinary.uris /tmp/ordinary.plan /tmp/ordinary.sums
PREPARE
