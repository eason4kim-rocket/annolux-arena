// 种子数据生成器：全部合成、原创，不抓取任何真实平台数据，不用闭源模型生成文案。
// 用法：node sites/shop/seed.ts [商品SPU数量，默认800]
import { readFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Rng } from "../../core/rng.ts";
import { openDb, contentHash } from "../../core/db.ts";
import { daysAgo, daysLater } from "../../core/clock.ts";
import { CARRIER_SQL, TRACKING_SQL } from "./logistics.ts";
import { t, tlist, LOCALE, localeSuffix } from "../../core/i18n.ts";

const here = dirname(fileURLToPath(import.meta.url));
// 每个地区一份模板库：商品、店铺、地址、券的文字是当地语言，结构、价格、库存、编号和中文版完全一致
export const TEMPLATE_DB = join(here, `../../data/shop${localeSuffix()}.template.db`);
const GENERATOR_SEED = 20261208;
const N_SPU = Number(process.argv[2] ?? 800);

// 虚构品牌名：两字组合，避开真实品牌
const BRAND_A = ["青", "山", "木", "白", "云", "禾", "知", "初", "半", "南", "北", "拾", "素", "野", "暖", "小"];
const BRAND_B = ["岚", "柠", "棉", "鹿", "舟", "麦", "夏", "屿", "川", "栖", "物", "集", "园", "简", "光", "果"];

// 品类 -> 商品名 -> 该商品可选规格；价格区间单位为元
export const COLOR_LIST = ["白色", "黑色", "灰色", "藏青", "卡其"];

export const CATALOG: Record<string, { items: Record<string, string[]>; price: [number, number] }> = {
  饮料冲调: { price: [25, 120], items: { 无糖气泡水: ["330ml×24", "480ml×15"], 冷萃咖啡: ["250ml×12", "25g×10条"], 乌龙茶饮: ["500ml×15", "1L×6"], 椰子水: ["330ml×12", "1L×6"], 纯牛奶: ["250ml×24", "1L×6"], 燕麦奶: ["1L×6", "250ml×12"] } },
  休闲零食: { price: [15, 160], items: { 每日坚果: ["30袋装", "750g"], 海苔脆: ["40g×6", "礼盒装"], 牛肉干: ["250g", "500g"], 冻干草莓: ["50g×3", "100g"], 全麦饼干: ["500g", "1kg"], 芝士薯片: ["70g×5", "家庭装"] } },
  厨房用品: { price: [19, 399], items: { 不粘炒锅: ["28cm", "32cm"], 陶瓷刀: ["三件套", "6寸"], 玻璃保鲜盒: ["三件套", "五件套"], 硅胶铲: ["两件套", "加厚款"], 电热水壶: ["1.7L", "1.5L"], 砧板: ["竹制大号", "加厚款"] } },
  家居日用: { price: [9, 199], items: { 折叠雨伞: ["晴雨两用", "加大款"], 棉麻抱枕: ["45×45cm", "2只装"], 收纳箱: ["大号", "3只装"], 香薰蜡烛: ["200g", "礼盒装"], 保温杯: ["500ml", "350ml"], 衣架: ["20只装", "防滑款"] } },
  数码配件: { price: [19, 599], items: { 无线鼠标: ["静音版", "双模版"], 蓝牙耳机: ["降噪版", "运动款"], 快充数据线: ["1米", "2米"], 充电宝: ["10000mAh", "20000mAh"], 机械键盘: ["87键", "104键"], 手机支架: ["桌面款", "车载款"] } },
  个护清洁: { price: [12, 299], items: { 洗发水: ["500ml", "750ml"], 牙膏: ["120g×3", "家庭装"], 洗衣凝珠: ["52颗", "100颗"], 抽纸: ["24包", "18包"], 沐浴露: ["750ml", "1L"], 电动牙刷: ["声波款", "替换刷头4支"] } },
  服饰鞋包: { price: [19, 299], items: { 纯棉T恤: ["男款", "女款"], 运动袜: ["5双装", "10双装"], 帆布包: ["大号", "通勤款"], 防晒衣: ["男款", "女款"], 休闲裤: ["男款", "女款"], 棒球帽: ["通用", "可调节"] } },
  母婴用品: { price: [19, 259], items: { 婴儿湿巾: ["80抽×10", "80抽×5"], 纸尿裤: ["M码", "L码"], 儿童水杯: ["300ml", "450ml"], 安抚奶嘴: ["0-6月", "6-18月"], 爬行垫: ["加厚", "折叠款"] } },
  运动户外: { price: [15, 399], items: { 瑜伽垫: ["8mm", "10mm"], 跳绳: ["计数款", "负重款"], 登山杖: ["碳素", "铝合金"], 速干毛巾: ["中号", "大号"], 护膝: ["2只装", "运动款"] } },
  图书文具: { price: [6, 199], items: { 中性笔: ["12支装", "0.5mm×10"], 笔记本: ["A5", "B5×4本"], 便利贴: ["6本装", "12本装"], 文件夹: ["A4×10", "风琴包"], 台灯: ["护眼款", "充电款"] } },
};

const SHOP_A = ["老街", "巷口", "邻里", "拾光", "好物", "日常", "小满", "安心", "木子", "巷尾"];
const SHOP_B = ["小铺", "优选", "百货", "杂货店", "生活馆", "专营店", "精选", "商行"];

// 其他地区的品牌字、店名用同样长度的词表替换，抽样顺序不变，所以生成出来的是“同一个世界”
const L_BRAND_A = tlist("brandA", BRAND_A), L_BRAND_B = tlist("brandB", BRAND_B);
const L_SHOP_A = tlist("shopA", SHOP_A), L_SHOP_B = tlist("shopB", SHOP_B);
const brandOf = (a: number, b: number) => (LOCALE === "zh-CN" ? BRAND_A[a] + BRAND_B[b] : t("{0}{1}", L_BRAND_A[a], L_BRAND_B[b]));
// 商品标题：品牌 + 品名 + 规格；阿拉伯语把品名放前面
const titleOf = (brand: string, noun: string, spec: string) => t("{0} {1} {2}", brand, t(noun), t(spec));
// 用户和地址（手机号格式按地区）
const PHONES: Record<string, [string, string]> = { "zh-CN": ["13800000001", "13900000002"], "en-US": ["2065550101", "5035550102"], "ar-SA": ["0550000001", "0560000002"] };

export function buildTemplate(): string {
  for (const f of [TEMPLATE_DB, TEMPLATE_DB + "-journal", TEMPLATE_DB + "-wal", TEMPLATE_DB + "-shm"]) if (existsSync(f)) rmSync(f);
  mkdirSync(dirname(TEMPLATE_DB), { recursive: true });
  const db = openDb(TEMPLATE_DB);
  db.exec(readFileSync(join(here, "schema.sql"), "utf8"));
  const rng = new Rng(GENERATOR_SEED);
  db.exec("BEGIN");

  db.prepare("INSERT INTO meta VALUES (?, ?)").run("generator_seed", String(GENERATOR_SEED));
  db.prepare("INSERT INTO meta VALUES (?, ?)").run("n_spu", String(N_SPU));
  const [me, mom] = PHONES[LOCALE];
  db.prepare("INSERT INTO users (id, name, phone) VALUES (1, ?, ?)").run(t("林小满"), me);
  const addr = db.prepare("INSERT INTO addresses (user_id,label,receiver,phone,region,detail,is_default) VALUES (1,?,?,?,?,?,?)");
  addr.run(t("家"), t("林小满"), me, t("北京市 朝阳区"), t("望京街道 花家地北里 7 号楼 3 单元 502"), 1);
  addr.run(t("公司"), t("林小满"), me, t("浙江省 杭州市 西湖区"), t("文三路 88 号 创新大厦 12 层"), 0);
  addr.run(t("妈妈"), t("王秀兰"), mom, t("四川省 成都市 武侯区"), t("玉林南路 21 号 2 栋 101"), 0);

  // 去重按中文名做（和原来一致），写库时换成当地语言的店名
  const shopNames = new Map<string, string>();
  const shopRng = rng.fork("shops");
  while (shopNames.size < 60) {
    const a = shopRng.int(0, SHOP_A.length - 1), b = shopRng.int(0, SHOP_B.length - 1);
    const zh = SHOP_A[a] + SHOP_B[b];
    if (!shopNames.has(zh)) shopNames.set(zh, LOCALE === "zh-CN" ? zh : t("{0} {1}", L_SHOP_A[a], L_SHOP_B[b]));
  }
  const insShop = db.prepare("INSERT INTO shops (name, rating) VALUES (?, ?)");
  for (const n of shopNames.values()) insShop.run(n, Math.round((4 + shopRng.next()) * 10) / 10);
  const nShops = shopNames.size;

  const cats = Object.keys(CATALOG);
  const insCat = db.prepare("INSERT INTO categories (name) VALUES (?)");
  for (const c of cats) insCat.run(t(c));

  const insSpu = db.prepare("INSERT INTO spus (category_id, name, noun) VALUES (?, ?, ?)");
  const insProd = db.prepare(
    "INSERT INTO products (spu_id,shop_id,title,price_cents,stock,rating,sales,free_shipping,active) VALUES (?,?,?,?,?,?,?,?,1)",
  );
  const spuRng = rng.fork("spus");
  const seen = new Set<string>();
  let spuId = 0;
  for (let tries = 0; spuId < N_SPU && tries < N_SPU * 20; tries++) {
    const ci = spuRng.int(0, cats.length - 1);
    const c = CATALOG[cats[ci]];
    const noun = spuRng.pick(Object.keys(c.items));
    const a = spuRng.int(0, BRAND_A.length - 1), b = spuRng.int(0, BRAND_B.length - 1), spec = spuRng.pick(c.items[noun]);
    const zhName = `${BRAND_A[a]}${BRAND_B[b]} ${noun} ${spec}`;
    if (seen.has(zhName)) continue;
    seen.add(zhName);
    const name = LOCALE === "zh-CN" ? zhName : titleOf(brandOf(a, b), noun, spec);
    insSpu.run(ci + 1, name, t(noun));
    spuId++;
    const base = spuRng.int(c.price[0], c.price[1]) * 100;
    const shops = spuRng.shuffle(Array.from({ length: nShops }, (_, i) => i + 1)).slice(0, spuRng.int(1, 4));
    for (const s of shops) {
      const price = Math.max(100, base + spuRng.int(-15, 15) * 50 + 90);
      insProd.run(spuId, s, name, price, spuRng.int(0, 9) === 0 ? 0 : spuRng.int(5, 500),
        Math.round((3.6 + spuRng.next() * 1.4) * 10) / 10, spuRng.int(0, 20000), spuRng.int(0, 2) > 0 ? 1 : 0);
    }
  }

  // 服饰类商品加颜色和尺码规格
  const VARIANT_NOUNS = ["纯棉T恤", "防晒衣", "休闲裤"];
  const COLORS = COLOR_LIST;
  const SIZES = ["S", "M", "L", "XL"];
  const varRng = rng.fork("variants");
  const insVar = db.prepare("INSERT INTO product_variants (product_id,color,size,stock) VALUES (?,?,?,?)");
  const vProducts = db.prepare(`SELECT p.id FROM products p JOIN spus s ON s.id=p.spu_id WHERE s.noun IN (${VARIANT_NOUNS.map(() => "?").join(",")}) ORDER BY p.id`).all(...VARIANT_NOUNS.map((n) => t(n))) as { id: number }[];
  for (const { id } of vProducts) {
    const colors = varRng.shuffle(COLORS).slice(0, varRng.int(2, 5));
    let total = 0;
    for (const c of colors) for (const sz of SIZES) {
      const st = varRng.int(0, 5) === 0 ? 0 : varRng.int(1, 60);
      total += st;
      insVar.run(id, t(c), sz, st);
    }
    db.prepare("UPDATE products SET has_variants=1, stock=? WHERE id=?").run(total, id);
  }

  // 通用优惠券（任务可以再追加）
  const insCoupon = db.prepare("INSERT INTO coupons (user_id,title,min_spend_cents,discount_cents,expires_at) VALUES (1,?,?,?,?)");
  insCoupon.run(t("全场满99减10"), 9900, 1000, daysLater(30));
  insCoupon.run(t("全场满199减25"), 19900, 2500, daysLater(30));
  insCoupon.run(t("新人券 满50减50"), 5000, 5000, daysAgo(3)); // 已过期，陷阱

  // 历史订单
  const insOrder = db.prepare(
    "INSERT INTO orders (user_id,address_id,coupon_id,subtotal_cents,discount_cents,total_cents,status,created_at) VALUES (1,?,NULL,?,0,?,?,?)",
  );
  const insItem = db.prepare("INSERT INTO order_items (order_id,product_id,qty,price_cents) VALUES (?,?,1,?)");
  const histRng = rng.fork("orders");
  const getProd = db.prepare("SELECT id, price_cents FROM products WHERE id = ?");
  const nProducts = Number((db.prepare("SELECT COUNT(*) AS n FROM products").get() as { n: number }).n);
  for (let i = 0; i < 8; i++) {
    const p = getProd.get(histRng.int(1, nProducts)) as { id: number; price_cents: number };
    const r = insOrder.run(histRng.int(1, 3), p.price_cents, p.price_cents, i < 6 ? "completed" : "shipped", daysAgo(40 - i * 5));
    insItem.run(Number(r.lastInsertRowid), p.id, p.price_cents);
  }
  db.exec("UPDATE orders SET carrier = " + CARRIER_SQL + ", tracking_no = " + TRACKING_SQL + " WHERE status IN ('shipped','completed')");
  db.exec("COMMIT");
  db.exec("VACUUM");
  const hash = contentHash(db);
  db.close();
  return hash;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const h = buildTemplate();
  const fileHash = createHash("sha256").update(readFileSync(TEMPLATE_DB)).digest("hex");
  console.log(`模板库已生成：${TEMPLATE_DB}\n内容哈希 ${h}\n文件哈希 ${fileHash}`);
}
