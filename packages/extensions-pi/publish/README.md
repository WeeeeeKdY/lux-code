# 发布到 pi.dev/packages

pi.dev/packages 没有提交入口，它是**抓 npm** 的。收录门槛只有一条：
`package.json` 里有 `"keywords": ["pi-package"]`（`scripts/publish-packages.mjs`
会自动加上）。所以流程就是：打成一个 npm 包 → `npm publish` → 等他们的索引扫到。

这里一个扩展一个包（12 个），源码不动，只在发布时拼装。

## 目录

```
publish/
  manifest.json        12 个包的元数据：包名 / 入口 / 描述 / 关键词 / 依赖 / 资源
  <包名>/README.md      每个包在 npm 和 gallery 上展示的正文
scripts/publish-packages.mjs   拼装 + 打包 + 发布
```

扩展源码仍然是单一来源：`extensions/*.ts` 和 `src/**`。脚本会算出某个扩展
真正需要的文件（传递 import + 同目录运行时资源，比如 `skills-policy.html`、
`src/openui/library.json`），按**原样的相对路径**拷进 `dist/<包名>/`——
所以扩展里的 `../src/xxx.ts` 一行都不用改。

## 用法

```bash
# 拼装到 dist/（已 gitignore）
node scripts/publish-packages.mjs build

# 拼装 + 看 tarball 里到底有什么
node scripts/publish-packages.mjs pack --only pi-todo

# 发布（需要先 npm login）
node scripts/publish-packages.mjs publish --dry-run
node scripts/publish-packages.mjs publish
node scripts/publish-packages.mjs publish --only pi-render-ui,pi-todo

# 换 scope（manifest.json 里的 scope 是占位）
node scripts/publish-packages.mjs publish --scope @yourname
```

## 加一个扩展

1. 在 `publish/manifest.json` 的 `packages` 里加一条：`name` / `entry` /
   `description` / `keywords`，有 npm 依赖就写 `dependencies`，
   用了 `typebox` 就写 `"peerDependencies": { "typebox": "*" }`
   （引擎要求 peer 范围是 `*`）。
2. 写 `publish/<包名>/README.md`。
3. `node scripts/publish-packages.mjs pack --only <包名>` 检查内容。

## 收录后的自查

```bash
curl -s "https://registry.npmjs.org/-/v1/search?text=keywords:pi-package" | head -c 300
```

`pi install npm:@lux/pi-todo` 能装上就说明 pi 那边也能认。

## 注意

- **`--access public` 必须带**：scoped 包不带会发成私有包，不会被收录。
- scope 必须是自己的 npm 用户名或自己建的 org，否则 publish 直接 403。
- npm 发布后 72 小时内不可撤销。
- 发版前 bump `manifest.json` 的 `version`（或给单个包写 `version`）。
