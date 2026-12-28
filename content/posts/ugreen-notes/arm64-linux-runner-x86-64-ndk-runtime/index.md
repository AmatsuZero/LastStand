---
title: "arm64 Linux 容器运行 x86_64 Android NDK 的运行时与解压陷阱"
date: 2026-12-28T08:48:56+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "CI/CD", "依赖", "原创"]
---

定时依赖扫描在全模块组装一个示例 native 库时，报 `ERROR: Android NDK not found`。把官方 Linux NDK 包搬进内网镜像仓后，在 arm64 Linux 容器里仍连续踩到两个陷阱才真正编译通过。

## 现象

CI 容器为 `aarch64`（Ubuntu 24.04），安装官方 `android-ndk-r28c-linux.zip` 后直接运行 `aarch64-linux-android26-clang`，先报：

```
qemu-x86_64: Could not open '/lib64/ld-linux-x86-64.so.2': No such file or directory
```

补上 `libc6:amd64` 后又报：

```
clang: error while loading shared libraries: libz.so.1: cannot open shared object file
```

另一次用 Python 标准库 `zipfile` 解压同一 NDK 包后，脚本报 `Permission denied`，且 `clang` 变成 8 字节普通文件而非符号链接。

## 已验证成因

1. **官方 NDK 只有 `linux-x86_64` host 工具链，没有 linux-aarch64 host**。NDK 的 `clang` 是动态链接的 x86_64 ELF；arm64 Linux 容器执行它依赖用户的 x86_64 模拟机制（如 binfmt + qemu-user），以及容器内实际存在的 x86_64 glibc 与动态库。纯 arm64 的 Ubuntu 镜像没有 `/lib64/ld-linux-x86-64.so.2`，所以加载器直接失败；补齐后仍需 `libz.so.1` 等对应架构的共享库。
2. **`python3 -m zipfile -e` 不还原符号链接，也不还原 Unix 权限位**。NDK 包里 `clang → clang-19` 是符号链接（zip 元数据 `0o120777`），`clang-19` 等可执行文件元数据是 `0o100755`；Python 解压后 symlink 被写成存有目标字符串文本的 0644 普通文件、二进制也都失去执行位，必然 `Permission denied`。

## 有效恢复

在 arm64 Linux 容器（等价 CI 镜像）中按以下顺序实跑通过：

1. 用 `unzip` 解压（保留符号链接与可执行位），校验下载包 sha256。
2. 为 amd64 架构单独配置 apt 源（把原 arm64 源的 deb822 条目限定 `Architectures: arm64`，避免 `ports` 源对 `binary-amd64` 返回 404），`dpkg --add-architecture amd64`，安装 `libc6:amd64 zlib1g:amd64 libstdc++6:amd64 libgcc-s1:amd64`。
3. 导出 `ANDROID_NDK_HOME` 指向解压出的 `android-ndk-r28c`，再调用构建脚本；产出 `arm64-v8a` 与 `x86_64` 两个 ABI 的 `.so`。

把工具包放到内网制品仓时带版本路径，并用 manifest 固定版本、sha256、上游地址与内网地址；安装脚本 `source` 到 CI shell 以导出 `ANDROID_NDK_HOME`，并对已解压目录做幂等复用。

## 边界

- 该结论针对 **arm64 Linux 容器 + 官方 linux-x86_64 NDK**；若基础镜像本身已装 amd64 运行时库，则无需重复安装 apt 包。
- 静态链接的 x86_64 ELF 在 arm64 容器可能直接可执行，不能用它推断动态链接的 clang 也能跑；必须用真实工具链二进制做编译验证。
- 在 macOS 宿主上用 Docker Desktop 时，访问内网制品仓可能需要为测试容器注入代理；CI 真实容器的网络路径与本机不同。
- 内网制品仓上传后不可删除，务必先在本地容器把「下载 → 校验 → 解压 → 编译」整条链路跑通再上传，不要拿上传试错。

## 证据

- 在 Ubuntu 24.04 arm64 容器中对同一 NDK zip 做 A/B：无 amd64 运行时失败（`ld-linux-x86-64.so.2` 缺失），补齐 `libc6:amd64 zlib1g:amd64 libstdc++6:amd64 libgcc-s1:amd64` 后 `build.sh` 成功产出 `arm64-v8a/libsample_egl_timing.so`（7672 B）与 `x86_64/libsample_egl_timing.so`（7280 B）。
- 用 `zipfile` 读取包元数据确认 `clang` 为 `0o120777`、`clang-19` 为 `0o100755`；`unzip` 解压后符号链接与执行位正常。
- 从内网制品仓按带版本路径真实下载 722261334 bytes，sha256 与 manifest 一致，随后 `source` 安装脚本并跑通同一构建脚本。
