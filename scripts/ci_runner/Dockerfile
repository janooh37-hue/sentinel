# One GitHub Actions job runs in one container of this image, then the container is
# deleted. It follows GitHub's ubuntu-24.04 machine as far as checks.yml needs, so the
# same steps work on both. runner.sh passes the newest runner version; a new version
# also refreshes every layer below it.
FROM ubuntu:24.04

ARG RUNNER_VERSION
ARG RUNNER_SHA256

ENV DEBIAN_FRONTEND=noninteractive
# The libraries after zstd are what the runner and actions/python-versions link to.
RUN echo "runner ${RUNNER_VERSION:?}" \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq lsb-release python3 sudo tzdata unzip xz-utils zip zstd \
      libbz2-1.0 libffi8 libgdbm6t64 libicu74 liblzma5 libncursesw6 libreadline8t64 \
      libsqlite3-0 libssl3t64 libuuid1 zlib1g \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --shell /bin/bash runner \
 && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner

# setup-python and setup-node use these instead of downloading them in every job.
ENV AGENT_TOOLSDIRECTORY=/opt/hostedtoolcache RUNNER_TOOL_CACHE=/opt/hostedtoolcache
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
RUN url="$(curl -fsSL https://raw.githubusercontent.com/actions/python-versions/main/versions-manifest.json \
      | jq -er '[.[] | select(.stable and (.version | startswith("3.12."))) | .files[] \
          | select(.platform == "linux" and .platform_version == "24.04" and .arch == "x64")][0].download_url')" \
 && mkdir /tmp/python && cd /tmp/python && curl -fsSL "$url" | tar -xz && bash ./setup.sh && rm -rf /tmp/python
RUN version="$(curl -fsSL https://nodejs.org/dist/index.json | jq -er '[.[] | select(.version | startswith("v24."))][0].version')" \
 && dir="$RUNNER_TOOL_CACHE/node/${version#v}/x64" && mkdir -p "$dir" \
 && curl -fsSL "https://nodejs.org/dist/$version/node-$version-linux-x64.tar.xz" | tar -xJ --strip-components=1 -C "$dir" \
 && touch "$dir.complete" \
 # Saves the apt download in e2e-smoke. `playwright install --with-deps` in the job adds
 # whatever a newer Playwright needs, so this version does not have to match exactly.
 && PATH="$dir/bin:$PATH" npx --yes playwright@1.64.1 install-deps chromium webkit \
 && rm -rf /var/lib/apt/lists/* /root/.npm \
 && chown -R runner:runner "$RUNNER_TOOL_CACHE"

USER runner
WORKDIR /home/runner/actions-runner
RUN curl -fsSLo /tmp/runner.tar.gz \
      "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-linux-x64-$RUNNER_VERSION.tar.gz" \
 && echo "$RUNNER_SHA256  /tmp/runner.tar.gz" | sha256sum --check \
 && tar -xzf /tmp/runner.tar.gz && rm /tmp/runner.tar.gz \
 && mkdir -p /home/runner/.cache

# runner.sh mounts a volume on ~/.cache: the only thing that lives longer than one job.
ENV UV_LINK_MODE=copy pnpm_config_store_dir=/home/runner/.cache/pnpm-store
CMD ["./run.sh"]
