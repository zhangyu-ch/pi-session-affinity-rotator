# pi-session-affinity-rotator

一个 Pi package，用于在保留本地对话历史的同时，轮换 provider 请求里的会话亲和 ID。

当中转站把同一个会话 ID 持续路由到异常账号时，可以手动生成一个新 ID，让下一次 provider 请求重新选择路由。可选的自动模式会在连续错误达到阈值后执行同样的轮换。

## 要求

- Pi `>= 0.82.0`
- Node.js `>= 22.19.0`

Pi `0.82.0` 之前没有 `before_provider_headers` hook，安装到旧版本时无法可靠改写最终请求头。

## 安装

从 GitHub 安装：

```bash
pi install git:github.com/zhangyu-ch/pi-session-affinity-rotator
```

安装后重新启动 Pi。也可以临时加载，不写入 Pi 设置：

```bash
pi -e git:github.com/zhangyu-ch/pi-session-affinity-rotator
```

本地开发时可以直接加载源码目录：

```bash
pi -e /absolute/path/to/pi-session-affinity-rotator
```

## 命令

| 命令                           | 行为                                               |
| ------------------------------ | -------------------------------------------------- |
| `/affinity`                    | 显示当前 provider 的状态，等同于 `status`          |
| `/affinity status`             | 显示模式、ID 状态、连续错误数和阈值                |
| `/affinity rotate`             | 立即生成新 ID，从下一次 provider 请求开始使用      |
| `/affinity reset`              | 恢复 Pi 原生 session ID；不会关闭自动模式          |
| `/affinity auto on`            | 为当前会话、当前 provider 开启自动轮换，并清零计数 |
| `/affinity auto off`           | 关闭当前会话、当前 provider 的自动轮换，并清零计数 |
| `/affinity threshold <正整数>` | 修改当前会话、当前 provider 的阈值，并清零计数     |
| `/affinity help`               | 显示命令用法                                       |

默认模式是手动，自动阈值为 `3`。

## 配置

配置文件有两级：

- 全局：`~/.pi/agent/affinity-rotator.json`
- 项目：`<项目>/.pi/affinity-rotator.json`

只有受信任项目的项目配置会被读取。项目文件按字段覆盖全局文件；缺少的字段继续使用全局值或内置默认值。

```json
{
  "auto": false,
  "threshold": 3,
  "errorStatuses": [401, 403, 408, 425, 429, "500-599"]
}
```

`errorStatuses` 支持：

- 单个状态码，例如 `429`
- 状态码族，例如 `"5xx"`
- 闭区间，例如 `"500-599"` 或 `"520-529"`

配置决定新 provider 状态的默认值。通过 `/affinity auto` 和 `/affinity threshold` 做出的会话内修改会持久化，并优先于配置默认值。

## 计数规则

自动模式默认关闭。开启后：

1. provider 通过 Pi hook 暴露的、符合 `errorStatuses` 的 HTTP 错误响应，每个计一次。
2. Pi `0.82.1` 的内置 OpenAI/Anthropic provider 不暴露失败的内部 HTTP 重试。扩展会从最终错误提取 HTTP 状态，并按整个失败的模型调用计一次。
3. 任意成功响应或明确未纳入规则的 HTTP 状态会清零连续错误计数；无法识别为 HTTP、网络或流式传输问题的业务错误不计数。
4. 没有 HTTP 响应的网络错误，以及收到成功响应后发生的流式传输错误，在模型调用最终失败时计一次。
5. 达到阈值后生成新 UUID，并把计数清零。
6. 当前请求及其已经开始的内部重试继续使用旧 ID；新 ID 从下一次 provider 请求生效。

扩展不会自动重发用户请求，避免重复计费或重复执行工具。

> Pi `0.82.1` 的扩展 API 无法满足“每个失败的内置 HTTP 重试都计一次”。例如一次模型调用内部连续请求三次 `500`，扩展只能在最终失败时计 `1`。本仓库用本地 HTTP runtime 集成测试锁定了这一边界。

## 改写范围

扩展只改写请求中已经启用且值为字符串的已知字段，不会凭空添加 header，也不会重新启用值为 `null` 或 `undefined` 的缓存字段。

已支持的请求头：

- `session_id`
- `session-id`
- `x-session-id`
- `x-client-request-id`
- `x-session-affinity`
- `x-affinity`
- `x-opencode-session`

已支持的顶层 payload 字段：

- `prompt_cache_key`
- `promptCacheKey`

payload 只改写顶层字段，不递归扫描消息内容。

## 状态隔离

- 状态按 Pi 会话和 provider 分开保存。
- `/resume` 和 `/reload` 会恢复同一会话的轮换 ID、自动模式、阈值与未完成计数。
- 切换 provider 不会影响其他 provider。
- 新建或 fork 后的不同原生 session ID 不会误用旧会话状态。
- 状态通过 Pi custom entry 保存，不进入模型上下文。
- `/affinity status` 只显示轮换 ID 的末 8 位，不输出完整 ID。

## 限制

- 中转站必须实际使用上述某个现有字段进行账号路由；如果它使用私有字段，需要在源码的已知字段列表中增加该字段。
- 该扩展针对 Pi 的 HTTP provider hook。复用长期 WebSocket 连接的 provider 可能仍保持旧连接级路由，需要切换到 HTTP/SSE 或重新建立连接。
- Pi `0.82.1` 的内置 OpenAI/Anthropic provider 只在请求成功后调用响应 hook；失败 HTTP 重试只能从最终错误识别一次，不能逐次计数。
- 无 HTTP 响应的内部网络重试同样不会逐次暴露，因此只能按最终失败计一次。
- `400`、`404`、`413`、`422` 默认不计数，因为它们通常表示参数、模型名或上下文问题；可通过配置显式加入。
- 如果 API key 本身永久失效，轮换亲和 ID 无法修复认证配置。

## 开发

```bash
git clone https://github.com/zhangyu-ch/pi-session-affinity-rotator.git
cd pi-session-affinity-rotator
npm install
npm run check
npm run pack:check
```

测试通过 Pi 扩展的命令和事件接口验证行为，并用本地临时 HTTP 服务验证 Pi runtime 的失败重试可见性；不依赖真实中转站或 API key。

## 许可

[MIT](./LICENSE)
