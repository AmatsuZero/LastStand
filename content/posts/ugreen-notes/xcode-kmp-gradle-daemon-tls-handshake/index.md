---
title: "Xcode 编译 KMP 时 TLS 握手失败：curl 返回 200，旧 Gradle daemon 仍报错"
date: 2026-12-01T14:54:09+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "Xcode", "KotlinMultiplatform", "Gradle", "Nexus"]
---

## 现象

开启 `KMP_DEBUG=1` 后，Xcode 通过 CocoaPods 的脚本阶段从源码构建共享 Framework。真机 Debug 构建停在 `:feature-device-discovery:compileKotlinIosArm64`。展开 Gradle 的 `What went wrong`，失败的是从 Nexus 获取 SNAPSHOT 的 `maven-metadata.xml` 和一个带时间戳版本的 POM。最底层异常是 `Remote host terminated the handshake`，随后是 `SSL peer shut down incorrectly`。此时还没有收到 HTTP 响应。

同一台 Mac 上，curl 请求日志里的完整元数据 URL 返回了 200。为了找到 curl 与构建之间的差异，同学保留了故障现场，在原进程里重新请求同一份文件。

## 已验证成因

Xcode 的 `JAVA_HOME` 指向 JDK 17，`GRADLE_USER_HOME` 指向项目专用目录。Gradle 9.4.1 按 `gradle/gradle-daemon-jvm.properties` 中的 `toolchainVersion=21` 选择执行构建的 JVM。故障机上实际运行的是 JDK 21。

| 故障机上的对照 | 结果 |
| --- | --- |
| curl、新启动的 JDK 17 和 JDK 21 进程，分别请求同一份元数据 | 全部返回 HTTP 200 |
| 在原有 Gradle daemon 内发起同一个 HTTPS 请求 | 仍报 `SSLHandshakeException`，解析出的 IP 与新进程相同 |
| 保留 Xcode 的工具链、Gradle 用户目录和依赖缓存，使用 `--no-daemon` 运行原失败任务 | 28 秒编译成功 |

证据将差异定位到了旧 daemon 的进程状态。具体是哪项 JVM 或 TLS 内部状态导致断连，现场没有进一步确定。

## 如何在故障机做对照

先在 Xcode 构建日志里找出两个目录，将下方占位值换成本机路径。在**共享模块的 Gradle Wrapper 所在目录**执行。若终端报 `Task 'compileKotlinIosArm64' not found`，先对齐 Xcode 的 iOS target 开关。本项目使用 `-Pugreen.enableIos=true`；本地若有更高优先级的显式关闭设置，也要核对。任务能被选中后，才能复现后面的依赖解析。

```bash
export JAVA_HOME='<Xcode 日志中的 JAVA_HOME>'
export GRADLE_USER_HOME='<Xcode 日志中的 GRADLE_USER_HOME>'
export KMP_PROBE_URL='<出错日志中完整的 HTTPS 元数据或 POM 地址>'
./gradlew --version
./gradlew --status
curl -sS --max-time 10 -o /dev/null -w 'HTTP=%{http_code} peer=%{remote_ip}\n' "$KMP_PROBE_URL"
```

下面的临时 init script 会在构建 JVM 内发起一次 GET。它打印进程号、实际 JDK、Gradle 用户目录、DNS 和请求结果，可以对照 `--status` 或 daemon 日志确认是否复用了出错的进程。普通运行和一次性进程使用同一份脚本，即使已有依赖缓存，两次也都会发起请求。

```bash
probe_dir="$(mktemp -d)"
cat > "$probe_dir/probe.gradle" <<'GROOVY'
gradle.beforeSettings {
    if (gradle.parent != null) return
    def url = new URI(System.getenv('KMP_PROBE_URL')).toURL()
    println "pid=${ProcessHandle.current().pid()} java=${System.getProperty('java.home')} gradleHome=${gradle.gradleUserHomeDir}"
    def connection = url.openConnection()
    try {
        println "dns=${InetAddress.getAllByName(url.host)*.hostAddress}"
        connection.connectTimeout = 5000
        connection.readTimeout = 8000
        connection.instanceFollowRedirects = false
        println "HTTP=${connection.responseCode}"
    } catch (IOException e) {
        println "${e.class.simpleName}: ${e.message}"
    } finally {
        connection.disconnect()
    }
}
GROOVY

task=':feature-device-discovery:compileKotlinIosArm64'
./gradlew -I "$probe_dir/probe.gradle" -Pugreen.enableIos=true "$task"
./gradlew -I "$probe_dir/probe.gradle" -Pugreen.enableIos=true --no-daemon "$task"
rm -f "$probe_dir/probe.gradle"
rmdir "$probe_dir"
```

`--no-daemon` 在需要匹配 JVM 参数时可以启动一次性 daemon。这里用它对比旧进程与新进程。如果原进程已经退出，保留“现场已恢复”的判断；事后一次成功无法还原旧进程的状态。

## 有效恢复与验证

**当旧 daemon 可复现握手失败、同环境的新进程成功时**，在同一个终端确认 `--status` 中没有仍需保留的进行中构建，再停止该用户目录、该 Gradle 版本的 daemon。这个命令可能停止多个匹配进程。保留原来的依赖缓存、仓库地址和 TLS 设置。

```bash
./gradlew --status
./gradlew --stop
./gradlew -Pugreen.enableIos=true :feature-device-discovery:compileKotlinIosArm64
```

故障机回显 `1 Daemon stopped`。随后用 Xcode 实际调用的脚本，按 `iphoneos / arm64 / Debug` 验证共享 Framework：链接、Compose 资源同步和 `:app-shared:syncFramework` 均通过，用时 1 分 24 秒，334 项任务中 78 项执行、256 项已是最新。使用者随后确认 Xcode 构建恢复。

## 适用边界

- 新旧进程都出现握手错误时，继续比较代理路由、证书链和服务端握手记录。若请求已经返回 401、403 或 404，应按实际 HTTP 状态核对权限或制品坐标。
- 现场的新旧进程解析到了相同 IP，新启动的同版本 JVM 也能完成握手。现有证据不足以归因于 DNS 缓存、证书过期或服务端只支持旧版 TLS。Gradle 的 `may not support ... TLS protocol versions` 提示本身无法区分这些原因。
- 上述耗时和恢复结果来自故障机排查报告。脚本覆盖了真机架构的 Debug Framework 构建；报告中宿主 Xcode 恢复由使用者确认，签名、分发和真机运行不在本次验证范围内。

相关笔记：[用真实任务区分 Gradle 的启动 JDK、后台 JVM 与缓存目录](../gradle-daemon-jvm-criteria-probe/)。
