# dsh-phone-access

让手机 App（`deepseek-harness-mobile`）连接这台电脑上的 DeepSeek Harness 桌面端。

## 它做什么

| 部分 | 作用 |
| --- | --- |
| Gateway | 只监听本机（127.0.0.1），把桌面端的会话转成手机用的 `/v1/...` 接口 |
| Front | 手机连的入口：处理密码登录，其余请求转给 Gateway |
| 隧道（可选） | 用 Cloudflare 给 Front 一个公网 https 地址 |
| 设置页 | 桌面端「设置 → 手机访问」：二维码、密码、连接方式、已配对设备 |

## 快速开始

1. 安装插件，打开桌面端「设置 → 手机访问」。
2. 在「连接方式」里选一种：
   - **局域网**：手机和电脑在同一个 Wi-Fi。连接不加密，只在可信网络使用。
   - **公网隧道**：需要先安装 cloudflared（macOS：`brew install cloudflared`）。插件不会自动下载。
3. 点「生成二维码」，用手机 App 扫码。二维码 5 分钟内有效，只能用一次。

也可以在手机上手动输入地址和密码。**公网地址必须是 https**，手机端会拒绝公网 http 地址。

## 默认值（都偏安全）

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 公网隧道 | 关闭 | 需要时在设置页打开 |
| 局域网 | 关闭 | |
| 提升权限 | 关闭 | 关闭时，手机不能开「完全访问」，不能在新目录建会话或添加工作区 |

设置页保存的选择存在 `~/.dsh/mobile-bridge/settings.json`，优先级高于 `cordis.patch.yml`。

## 安全要点

- **凭证**：手机拿到的是设备令牌，桌面端只存它的哈希。90 天不用自动失效，最多 20 台设备。
- **移除设备**：在设置页移除后立即失效，正在连着的手机也会马上断开。手机上点「忘记此桌面端」也会通知桌面端作废令牌。
- **改密码**：会询问是否同时让所有手机退出。如果怀疑密码泄露，选「确定」。
- **限流**：同一来源连续 5 次登录或配对失败，锁 1 分钟；全部来源累计 40 次失败，整个入口暂停 1 分钟。
- **文件**：`~/.dsh/mobile-bridge/` 目录和其中文件只有本人可读写。`status.json` 不再保存密码。
- **入口校验**：只转发普通路径请求（`/xxx`），拒绝 `http://别的主机/...` 这类请求，防止被当成跳板访问其他服务。

## 数据文件

`~/.dsh/mobile-bridge/`：

| 文件 | 内容 |
| --- | --- |
| `password` | 访问密码 |
| `devices.json` | 已配对设备（名称、时间、令牌哈希） |
| `settings.json` | 设置页保存的选择 |
| `status.json` | 当前地址、端口、隧道错误（不含密码） |

## 开发

```bash
npm run typecheck   # 类型检查
npm test            # 路由测试 + 安全测试
npm run verify      # 类型检查 + 打包 + 语法检查（npm pack 前自动执行）
```

接口和手机端一一对应，改接口时请同时改 `deepseek-harness-mobile/src/api/mobile-api.ts`。

## 名字说明

npm 包名是 `dsh-phone-access`，代码仓库目录叫 `dsh-mobile-bridge`，两者是同一个东西。设置页内部的 RPC 通道沿用 `/dsh-mobile-bridge`。

更新内容见 [CHANGELOG.md](CHANGELOG.md)。界面说明见 [docs/UI.md](docs/UI.md)。
