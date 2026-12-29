# bench/Dockerfile — 一个镜像装下全部被测 agent。
#
# 为什么一个镜像：对照实验的前提是「同一环境」。分开建镜像，node/git 的版本差异会
# 混进 agent 的差异里。镜像大一点，但只建一次、所有 run 共享。
#
# 网络（这台机器实测）：docker.io / deb.debian.org 都不通 →
#   基础镜像走国内镜像源，apt 换 aliyun。换一台机器跑，改这两行即可。
FROM docker.m.daocloud.io/library/node:22-bookworm-slim

RUN set -eux; \
    sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      git ripgrep fd-find python3 jq patch ca-certificates; \
    rm -rf /var/lib/apt/lists/*; \
    # debian 的 fd-find 装出来叫 fdfind，lux/pi 找的是 fd
    ln -sf "$(command -v fdfind)" /usr/local/bin/fd

# 版本钉死：同一个镜像 = 同一次对比里所有人的 node/git/CLI 版本都一样。
# pi 钉 1.10.0，与 lux 内嵌的引擎同版本 —— 这样「引擎 vs 产品层」才可比。
# lux-extensions 单独装一份（顶层全局包）：bench 有个「pi + lux-extensions」对照 ——
# 用来回答「差异是扩展带来的，还是 lux 自己的运行时/补丁带来的」。
RUN npm i -g \
      lux-code@0.2.4 \
      @earendil-works/pi-coding-agent@1.10.0 \
      @anthropic-ai/claude-code@2.1.358 \
      @openai/codex@0.180.0 \
      opencode-ai@1.19.6 \
      lux-extensions@0.2.2

WORKDIR /work

# SWE-bench 的题是 python 仓库：判分要 pip（装 repo 自己的依赖）+ pytest。
# 放在最后，前面那层 npm 的缓存不用重跑。
# pip 默认源（files.pythonhosted.org）在这台机器上下不动 → 走 aliyun 镜像。
# 设成 ENV：运行时 `pip install -e .` 装 repo 自己的依赖也自动用它。
ENV PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/ \
    PIP_TRUSTED_HOST=mirrors.aliyun.com \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3-pip; \
    rm -rf /var/lib/apt/lists/*; \
    python3 -m pip install -q --break-system-packages pytest setuptools-scm wheel; \
    # setuptools-scm：--no-build-isolation 装老仓库（pip install -e .）时 setup.py 要用它

