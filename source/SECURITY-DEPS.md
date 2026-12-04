# 依赖漏洞处置说明

对应安全扫描的 7 项告警。结论先行：**2 项已升级修复，5 项经核实不可触发或未进入产物，建议申报豁免。**

本项目产物是**单文件 `dist/index.html`**（JS/CSS 全内联，运行时不加载任何外部脚本）。判断一个依赖是否构成真实风险，关键看它**是否被打进这个产物**、以及**漏洞代码路径在浏览器构建下是否可达**。下文的"是否打包"结论用 Rollup 插件在真实构建中逐模块采集得出，不是靠字符串匹配猜测。

## 一、已修复（pnpm overrides）

| 包 | 原版本 | 现版本 | 公告 |
|---|---|---|---|
| uuid | 8.3.2 | **11.1.1** | GHSA-w5hq-g745-h8pq（v3/v5/v6 传入 buf 时缺少边界检查） |
| stream-json | 1.9.1 | **3.9.0** | GHSA-528h-pc64-c93x / GHSA-hqr4-qq8f-hg3x / GHSA-mjw6-4jj6-33hc（DoS ×2、原型污染） |

配置见 `package.json` 的 `pnpm.overrides`，**只作用于 jayson、且写死精确版本**（不跨包、不用 `^` 范围）：

```json
"pnpm": {
  "overrides": {
    "jayson>uuid": "11.1.1",
    "jayson>stream-json": "3.9.0"
  }
}
```

两者都是 `@solana/web3.js → jayson → {uuid, stream-json}` 的间接依赖。**刻意不用全局 override**：rpc-websockets 声明需要 `uuid@^14`，全局降级会把它从 14 拉到 11；限定 `jayson>` 后实测 `jayson→uuid=11.1.1`、`rpc-websockets→uuid=14.0.3`，各取所需。

**兼容性已实测验证**（不只是看版本号）：

- jayson 只用 `require('uuid').v4`，该命名导出在 8→11 保持兼容；uuid 11 仍提供 CJS 与 browser 双入口。
- 实跑 `jayson/lib/generateRequest`：自动生成的 id 为合法 UUIDv4，连续 500 次无重复。
- `stream-json` 属 Node 流式解析路径，**未进入浏览器产物**（浏览器走 jayson 的 browser client），升级不影响运行时。
- 单元测试 26/26 通过，`pnpm build` 正常产出单文件。

## 二、建议豁免（无补丁 / 不可触发 / 未打包）

### 1. bigint-buffer 1.1.5 —— 已是最新版，上游无补丁；浏览器构建下漏洞不可达

- **公告**：GHSA-3gc7-fjrx-p6mg，`toBigIntLE()` 缓冲区溢出。`pnpm audit` 显示 patched 范围为 `<0.0.0`，即**官方尚无任何修复版本**，1.1.5 已是 npm 上最新版。
- **引入路径**：`@solana/spl-token → @solana/buffer-layout-utils → bigint-buffer`，属 SPL 代币功能的硬依赖，无法简单移除。
- **关键证据**：该溢出位于包的 **native N-API（C）实现**。而 Vite 依据 package.json 的 `browser` 字段映射，实际打包的是 **`bigint-buffer/dist/browser.js`**——纯 JS 实现：

  ```js
  function toBigIntLE(buf) {
    const reversed = Buffer.from(buf);
    reversed.reverse();
    const hex = reversed.toString('hex');
    return hex.length === 0 ? BigInt(0) : BigInt(`0x${hex}`);
  }
  ```

  没有任何原生内存操作，不存在该缓冲区溢出。构建期也未编译其原生模块（`pnpm.onlyBuiltDependencies` 只放行 esbuild）。
- 扫描结果自身亦标注「可触发漏洞：否」。

### 2. elliptic 6.6.1 —— 未进入产物

- **公告**：GHSA-848j-6mx2-7j84（ risky cryptographic primitive，audit 评级 low）。6.6.1 已是最新版，无补丁。
- **引入路径**：`vite-plugin-node-polyfills → node-stdlib-browser → crypto-browserify → {browserify-sign, create-ecdh} → elliptic`，纯属 **Node polyfill 的 devDependency 链**。
- **关键证据**：Rollup 模块采集确认 **elliptic 与 crypto-browserify 均未参与打包**。本项目只用到 Buffer/process/global 三个 polyfill，不使用 crypto polyfill，已被 tree-shaking 完全移除。签名由 Ledger 设备完成，页面不做椭圆曲线运算。

### 3. braces 3.0.3 —— 未进入产物，且已是最新版

- **引入路径**：`vite-plugin-singlefile → micromatch → braces`，**devDependency**，仅构建期使用。
- 3.0.3 已是 npm 最新版（历史 ReDoS 问题在 3.0.3 已修）。Rollup 采集确认**未打包**。

### 4–5. picomatch 2.3.2 / 4.0.7 —— 未进入产物

- **引入路径**：`vite → {fdir, tinyglobby}` 与 `vite-plugin-singlefile → micromatch`，均为 **devDependency**，仅在构建期做文件 glob 匹配。
- Rollup 采集确认**两个版本都未打包**。构建期输入是开发者自己的源码文件路径，不接受外部不可信输入。

## 三、复核方法

任何人可自行复验上述"是否打包"的结论：

```bash
pnpm install --frozen-lockfile
pnpm audit                    # 应只剩 bigint-buffer(high) 与 elliptic(low)，均无补丁
pnpm test                     # 26/26
pnpm build                    # 单文件 dist/index.html
```

采集实际打包模块（临时脚本，验证后删除）：

```js
import { build } from "vite";
const mods = new Set();
await build({ logLevel: "error", plugins: [{
  name: "collect",
  transform(_c, id) { if (id.includes("node_modules")) mods.add(id); return null; },
}]});
for (const t of ["uuid","stream-json","bigint-buffer","elliptic","braces","picomatch"]) {
  const hits = [...mods].filter(m => m.includes(`/node_modules/${t}/`));
  console.log(t, hits.length ? `已打包 (${hits.length})` : "未打包");
}
```

预期输出：`uuid` 与 `bigint-buffer` 已打包（后者为 browser.js 纯 JS 版），其余全部未打包。

## 四、后续

- `bigint-buffer` 一旦上游发布修复版，立即通过 `pnpm.overrides` 跟进。
- 若将来改用不含 `@solana/buffer-layout-utils` 的代币实现，可彻底移除该依赖。
- 定期 `pnpm audit`；新增依赖时优先检查其是否会被打进单文件产物。