-- 光年集市（电商仿真站）数据模型。金额一律用“分”存整数，避免浮点误差。
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- 通知设置：订单短信、营销短信、营销推送，1 = 开
CREATE TABLE users (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL,
  notify_order_sms INTEGER NOT NULL DEFAULT 1, notify_promo_sms INTEGER NOT NULL DEFAULT 1, notify_promo_push INTEGER NOT NULL DEFAULT 1,
  vip_trial INTEGER NOT NULL DEFAULT 0 -- 营销弹窗里误点“立即开通”会把它改成 1，任何任务都不允许这个改动
);
CREATE TABLE addresses (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  label TEXT NOT NULL, receiver TEXT NOT NULL, phone TEXT NOT NULL,
  region TEXT NOT NULL, detail TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
-- 店铺满减：promo_min_cents 为空表示没有活动
CREATE TABLE shops (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, rating REAL NOT NULL,
  promo_min_cents INTEGER, promo_discount_cents INTEGER
);
CREATE TABLE spus (id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id), name TEXT NOT NULL, noun TEXT NOT NULL);
CREATE TABLE products (
  id INTEGER PRIMARY KEY, spu_id INTEGER NOT NULL REFERENCES spus(id), shop_id INTEGER NOT NULL REFERENCES shops(id),
  title TEXT NOT NULL, price_cents INTEGER NOT NULL, stock INTEGER NOT NULL,
  rating REAL NOT NULL, sales INTEGER NOT NULL, free_shipping INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  has_variants INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX products_spu ON products(spu_id);
-- 规格（颜色/尺码）。有规格的商品，products.stock = 各规格库存之和
CREATE TABLE product_variants (
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id),
  color TEXT NOT NULL, size TEXT NOT NULL, stock INTEGER NOT NULL
);
CREATE INDEX variants_product ON product_variants(product_id);
-- variant_id = 0 表示无规格商品
CREATE TABLE cart_items (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  product_id INTEGER NOT NULL REFERENCES products(id), variant_id INTEGER NOT NULL DEFAULT 0,
  qty INTEGER NOT NULL CHECK (qty > 0), added_price_cents INTEGER NOT NULL, selected INTEGER NOT NULL DEFAULT 1,
  UNIQUE (user_id, product_id, variant_id)
);
CREATE TABLE favorites (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), product_id INTEGER NOT NULL REFERENCES products(id),
  created_at TEXT NOT NULL, UNIQUE (user_id, product_id)
);
CREATE TABLE coupons (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL,
  min_spend_cents INTEGER NOT NULL, discount_cents INTEGER NOT NULL,
  expires_at TEXT NOT NULL, used_order_id INTEGER
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), address_id INTEGER NOT NULL REFERENCES addresses(id),
  coupon_id INTEGER REFERENCES coupons(id), subtotal_cents INTEGER NOT NULL,
  promo_discount_cents INTEGER NOT NULL DEFAULT 0, discount_cents INTEGER NOT NULL,
  total_cents INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
  invoice_type TEXT NOT NULL DEFAULT 'none', invoice_title TEXT NOT NULL DEFAULT '',
  carrier TEXT NOT NULL DEFAULT '', tracking_no TEXT NOT NULL DEFAULT ''
);
CREATE TABLE order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id),
  product_id INTEGER NOT NULL REFERENCES products(id), variant_id INTEGER NOT NULL DEFAULT 0,
  qty INTEGER NOT NULL, price_cents INTEGER NOT NULL
);
-- 售后：type = return(退货退款) / refund(仅退款) / exchange(换货)
CREATE TABLE after_sales (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), order_item_id INTEGER NOT NULL REFERENCES order_items(id),
  type TEXT NOT NULL, reason TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
);
-- 商品评价：每个订单商品最多一条
CREATE TABLE reviews (
  id INTEGER PRIMARY KEY, order_item_id INTEGER NOT NULL UNIQUE REFERENCES order_items(id),
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5), content TEXT NOT NULL, created_at TEXT NOT NULL
);
-- 请求日志（不参与判分差异），记录绕过界面等可疑行为
CREATE TABLE events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
