# 发布到社区

目标列表：[awesome-dsh-plugin](https://awesome-dsh-plugin.com)（当前收录 10365 个插件）。

## 官方要求核对

| 要求 | 本插件 | 说明 |
|---|---|---|
| `package.json` 声明 `dsh.bundle.patch` | ✅ | 已声明，且 `cordis.patch.yml` 在仓库根 |
| 有真实可用代码 | ✅ | 30 个源文件，47 项协议自检全通过 |
| 仓库创建满 1 天 | ⬜ | 你自己建仓后计时 |
| 加 `dsh-plugin` topic | ⬜ | GitHub 仓库设置里加 |
| 活跃维护 | ⬜ | 持续更新即可 |
| 描述属实、无营销词 | ✅ | 见 `docs/community-entry.yml` |
| 分类准确 | ✅ | `model`（模型提供方） |

> 官方明说：**最常见的被拒原因是只声明了 `dsh.client` 而没有 `dsh.bundle`** —— 那样无法安装。
> 本插件两者都有，这条不会踩。

## 第 1 步：建 GitHub 仓库

```sh
cd ~/.dsh/local-plugins/dsh-loomy
git init
git add .
git commit -m "dsh-loomy 0.1.0"
git branch -M main
git remote add origin https://github.com/kukonce/dsh-loomy.git
git push -u origin main
```

**提交前务必确认**：`.gitignore` 已排除运行时状态（`accounts.json` 里有你的登录凭证）。
`.gitignore` 已经写好，但推完去 GitHub 网页上看一眼文件列表，确认那个文件不在。

然后：
- 仓库 **Settings → Topics** 加 `dsh-plugin`
- 把 `package.json` 里 4 处 `kukonce` 换成你的用户名

## 第 2 步：发布到 npm（可选但推荐）

列表里 5123 个插件是 npm 包，5242 个是 GitHub 直装。**只发 GitHub 也能收录**，但 npm 的安装命令更短、有版本管理。

```sh
npm login
npm publish --access public
```

包名 `@kukonce/dsh-loomy` 用 npm 用户 `kukonce` 的个人 scope 发布；
例如 `@你的用户名/dsh-loomy`，同时同步修改 `cordis.patch.yml` 里的 `name`。

## 第 3 步：提交收录 PR

在 `awesome-dsh-plugin` 仓库新建**一个文件**：

    路径：data/plugins/kukonce__dsh-loomy.yml
    内容：docs/community-entry.yml（改掉 kukonce）

就这一个文件，不要手工编辑 README（它们由脚本生成）。

## 第 4 步：其他渠道

- 给 GitHub 仓库打 `dsh-plugin` topic 后，会自动出现在
  [github.com/topics/dsh-plugin](https://github.com/topics/dsh-plugin)
- 装 `dsh-market` 插件的用户可以在「插件 → 发现」里直接搜到（它索引同一份
  `dsh-plugin-catalog`）

## 发布前最后检查

```sh
# 1. 协议自检（会花约 1 次免费模型调用，不扣积分）
npm run verify

# 2. 确认没有被忽略的敏感文件混进提交
git status --ignored | grep -E 'accounts|expired|catalog|daily-grant'
```

## 已知的、要在 PR 描述里主动说明的点

诚实说明这些，比被 reviewer 发现要好：

1. **非官方集成** —— 接口是逆官方客户端得到的，无公开文档。
2. **内嵌客户端凭据** —— `src/core/endpoints.js` 里有 iFlytek CAccount 的 app key
   （随每个 Loomy 安装包以混淆形式分发，标识的是客户端应用而非用户，没有用户手机号+验证码无法使用）。
   这是为了让插件开箱即用，且可用环境变量覆盖。
3. **会话明文存储** —— `accounts.json` 存 bearer session，权限 0600。Loomy 的 session
   本身不加密，没有可用的加密层。
4. **生图模型不支持对话** —— 目录里有 3 个 `type: image` 的模型，只列在选择器外并标注。
## 本地安装名与 npm 发布名是两回事

npm 上发布的是 `@kukonce/dsh-loomy`（用户装这个），但本地源码、profile 依赖行和
`cordis.patch.yml` 写的都是 `@loomy/dsh-loomy`。

宿主的 client 模块装载器（dsh-client-modules 的 `nearestPackage`）从被导入模块位置向上找最近的
package.json，**要求 manifest.name 与 loader row 的 specifier 完全一致**才认领该包的 client 半截。
而 profile 用的是 `file:` 依赖：`pnpm install` 会把本目录硬链接进 node_modules，**源目录的
package.json 就是已装副本的 package.json**。所以：

- 源目录的 name 必须是 `@loomy/dsh-loomy`，改名会让 client bundle 从 boot 图里消失
  （宿主半截照常启动，WebView 里胶囊/设置面板永不加载，无任何报错，factory 从未执行）；
- 只有发布出去的 tarball 才叫 `@kukonce/dsh-loomy`，由 `scripts/publish-npm.mjs` 在临时
  目录里改完名字再 pack；
- 不要手工改已装副本的 package.json —— 下次 `pnpm install` 会被源目录覆盖，改动不持久。
  `scripts/sync-installed.mjs` 会在同步前校验源 name，不匹配直接退出。
