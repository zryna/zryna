# Only the reviewed ordinary fixture runs here. The prefix still observes the runner.
FROM ubuntu:noble-20260930.1@sha256:a2d43bffc46670d7108bb3c0468c67c5557c4c92e83e1e34cbff1322ad1b94dc

# Use the public HTTPS roots during the build only. Keep apt signature and hash checks.
RUN --mount=type=secret,id=roots,required=true,mode=0444 \
    set -eu; \
    for suite in noble noble-updates noble-security; do \
        echo "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20261008T000000Z/ $suite main"; \
    done > /etc/apt/fixture.list; \
    apt_fixture() { \
        apt-get -o Dir::Etc::sourcelist=/etc/apt/fixture.list \
            -o Dir::Etc::sourceparts=- -o Acquire::https::CaInfo=/run/secrets/roots \
            -o Acquire::Languages=none -o Acquire::Retries=2 -o APT::Update::Error-Mode=any "$@"; \
    }; \
    apt_fixture update; \
    DEBIAN_FRONTEND=noninteractive apt_fixture install -y --no-install-recommends \
        gcc binutils libc6-dev python3 git; \
    dpkg-query -W gcc-13-x86-64-linux-gnu binutils-x86-64-linux-gnu libc6-dev libc6 \
        libasan8 libubsan1 libgcc-s1 libgcc-13-dev
