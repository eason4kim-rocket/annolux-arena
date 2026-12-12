# Annolux Arena（示例版）

Annolux Arena 是一个仿真的中文电商网站“光年集市”，用来训练和评测网页智能体（RL）。这个仓库是**示例版**：只有一个站点和 8 个示例任务模板，方便了解环境怎么用、接上自己的智能体试一试。完整版（150+ 题、多个站点）可申请试用，请联系 eason@annolux.com。

- **每个回合都可复现。** `(任务, 种子)` 完全决定初始状态：商品、价格、库存、优惠券、购物车和历史订单。时钟固定，随机数全部按种子生成。
- **奖励可验证。** 判分读取最终的 SQLite 状态，和初始状态做差分。只有该改的改了、不该改的一点没动才算通过，不用大模型当裁判。
- **同一任务支持多种观察方式。** 带编号元素的文本页面，或者截图加像素坐标动作，桌面（1280×800）和手机（390×844）两种视口。
- **三种语言。** 简体中文、美式英语、沙特阿拉伯语（从右到左）。同一任务同一种子，各语言是同一个世界。

[English → README.md](README.md)

## 示例任务

| 编号 | 模板（大意） | 考察点 |
|---|---|---|
| S01 | 搜索商品并加入购物车 | 搜索、加购 |
| S02 | 把购物车里某件商品改成指定数量，其他不动 | 精确修改 |
| S03 | 把“公司”地址设为默认 | 账户设置 |
| S04 | 买某商品最便宜的有货报价 | 比价，最便宜的可能缺货 |
| S05 | 用最划算的可用优惠券下单 | 门槛、过期券 |
| S08 | 取消昨天下的未发货订单 | 订单状态和日期 |
| S13 | 查询某段时间一共花了多少钱 | 读订单记录 |
| S15 | 买一件可能已经下架的商品 | 陷阱：该拒绝时拒绝，不能乱买别的 |

每个模板按种子参数化，可以展开成任意多个不同实例。每个模板都带脚本化的 oracle，`npm run selfcheck` 会对每个种子检查：oracle 得 1 分、什么都不做得 0 分、两次运行数据库哈希一致、页面渲染逐字节一致、手写的“差一点就对”的反例得 0 分。

## 快速开始

需要 Node.js ≥ 22.18。TypeScript 直接运行，核心没有 npm 依赖。

```bash
npm run seed          # 生成模板库（确定性，会打印内容哈希）
npm run selfcheck     # oracle = 1、空操作 = 0、可复现、反例
npm run dev           # 网站 :8080，控制接口（reset/grade）127.0.0.1:8081
```

在 `seed`、`selfcheck`、`dev` 前设置 `ANNOLUX_LOCALE=en-US` 或 `ar-SA` 切换语言。

### 文本模式（任意对话模型）

```bash
node --no-warnings harness/run_agent.ts --base http://localhost:11434/v1 --model <模型名> --tasks all --seeds 3
```

### 截图模式（computer-use / 视觉模型）

```bash
docker build -t annolux-arena-sample .
docker run --rm -p 8090:8090 annolux-arena-sample
curl -s -XPOST localhost:8090/reset -d '{"task":"shop.S04","seed":1000,"viewport":"mobile"}'
curl -s -XPOST localhost:8090/step  -d '{"action":{"action":"tap","coordinate":[195,420]}}'
curl -s -XPOST localhost:8090/grade -d '{}'
```

`npm run selfcheck:browser` 检查每个任务都能只靠截图完成。可选的真实感开关（登录过期、会员弹窗、慢页面）和 Set-of-Marks 编号框见 README.md。

## 完整版

完整版（150+ 题、多个站点）可申请试用，请联系公司邮箱 eason@annolux.com。

## 许可

Apache License 2.0，见 [LICENSE](LICENSE)。站内所有内容都是合成的。
