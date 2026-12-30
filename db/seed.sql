-- internal.reset_data(): deletes everything and writes the default data again.
-- All values are fixed, so ids, counts and sums are the same after every reset. All people are invented.
SET ROLE qapractice_owner;

CREATE OR REPLACE FUNCTION internal.reset_data() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, internal, pg_temp SET timezone = 'UTC' AS $$
BEGIN
  TRUNCATE users, addresses, categories, products, orders, order_items, payments, reviews, audit_log RESTART IDENTITY;

  -- 50 users: u-1000 admin, u-1001 qa, then customers. The last 10 registered recently and have no order.
  -- Everyone can sign in with the password Practice123!
  -- Mia (u-1002) is the public demo customer. Her address is the API test account. Nobody can create this mailbox.
  INSERT INTO users (email, first_name, last_name, phone, role, status, password_hash, last_login, created_at, updated_at)
  SELECT
    CASE n WHEN 0 THEN 'admin@hakdogan.com' WHEN 1 THEN 'alex@hakdogan.com' WHEN 2 THEN 'apitestaccount@mail.hakdogan.com'
           ELSE lower(f || '.' || l) || '@example.com' END,
    f, l,
    CASE WHEN n % 6 = 5 THEN NULL ELSE '+1-555-01' || lpad(n::text, 2, '0') END,
    CASE n WHEN 0 THEN 'admin' WHEN 1 THEN 'qa' ELSE 'customer' END,
    CASE WHEN n > 1 AND n % 9 = 4 THEN 'inactive' ELSE 'active' END,
    'scrypt:qapractice-seed-salt:ff6e7bb7c1029e8f7357c2f57ade977e1676fe574502565d29a881d90b1439c8',
    CASE WHEN n = 1 THEN timestamptz '2026-05-02 21:18:00+00'
         WHEN n >= 44 THEN NULL
         ELSE timestamptz '2026-11-30 08:00:00+00' - n * interval '31 hours' END,
    created, created
  FROM (
    SELECT (i - 1)::int AS n, f, l,
      CASE WHEN i <= 40 THEN timestamptz '2025-06-01 09:00:00+00' + i * interval '5 days'
           ELSE timestamptz '2026-11-20 09:00:00+00' + (i - 40) * interval '1 day' END AS created
    FROM unnest(
      ARRAY['Admin','Alex','Mia','Noah','Emma','Liam','Sofia','Lucas','Elif','Jonas','Anna','Can','Laura','Omar','Nina','Paul','Zeynep','David','Julia','Marco','Lena','Deniz','Clara','Ivan','Sara','Felix','Maya','Tom','Ayse','Leo','Ines','Max','Eva','Kerem','Lily','Hugo','Nora','Emre','Ella','Adam','Selin','Oscar','Ruth','Bora','Iris','Theo','Leyla','Simon','Alma','Yusuf'],
      ARRAY['User','Morgan','Schmidt','Brown','Fischer','Wilson','Rossi','Martin','Kaya','Weber','Novak','Demir','Klein','Haddad','Larsen','Walker','Arslan','Cohen','Wagner','Bianchi','Hoffmann','Yildiz','Dubois','Petrov','Lopez','Bauer','Patel','Taylor','Celik','Moreau','Silva','Braun','Horvat','Aydin','Evans','Garcia','Berg','Sahin','Murphy','Nowak','Koc','Lind','Baker','Polat','Vogel','Janssen','Ozturk','Keller','Costa','Aksoy']
    ) WITH ORDINALITY AS people(f, l, i)
  ) p
  ORDER BY n;

  -- Users with an id that divides by 8 have no address. Every third user also has a billing address.
  INSERT INTO addresses (user_id, type, street, city, postal_code, country)
  SELECT u.id, t.type,
    (ARRAY['Main Street','Park Avenue','Station Road','Garden Lane','Lake View'])[1 + u.id % 5] || ' ' || (1 + (u.id * 7) % 120),
    c.city, lpad(((u.id * 137) % 90000 + 10000)::text, 5, '0'), c.country
  FROM users u
  CROSS JOIN (VALUES ('shipping'), ('billing')) AS t(type)
  JOIN (VALUES (0,'Berlin','DE'), (1,'Istanbul','TR'), (2,'London','GB'), (3,'Hamburg','DE'),
               (4,'Amsterdam','NL'), (5,'Vienna','AT'), (6,'Berlin','DE')) AS c(k, city, country) ON c.k = u.id % 7
  WHERE u.id % 8 <> 0 AND (t.type = 'shipping' OR u.id % 3 = 0)
  ORDER BY u.id, t.type DESC;

  -- Gift Cards has no product.
  INSERT INTO categories (parent_id, name) VALUES
    (NULL, 'Courses'), (NULL, 'Books'), (NULL, 'Accessories'), (NULL, 'Gift Cards'),
    (1, 'UI Testing'), (1, 'API Testing'), (1, 'Databases'), (3, 'Stationery'), (3, 'Desk');

  -- 40 products. The last 4 were never sold.
  INSERT INTO products (category_id, sku, name, price, stock, is_active, created_at, updated_at)
  SELECT c.id, p.sku, p.name, p.price, p.stock, p.active, timestamptz '2025-05-20 10:00:00+00', timestamptz '2025-05-20 10:00:00+00'
  FROM (VALUES
    (1,'QA-COURSE-01','QA Fundamentals Course',149.00,500,true,'Courses'),
    (2,'PW-01','Playwright Course',149.00,500,true,'UI Testing'),
    (3,'SE-01','Selenium Course',129.00,500,true,'UI Testing'),
    (4,'API-01','API Testing Course',99.00,500,true,'API Testing'),
    (5,'PW-02','Playwright Advanced Course',199.00,300,true,'UI Testing'),
    (6,'SE-02','Selenium with Cucumber Course',159.00,300,true,'UI Testing'),
    (7,'API-02','REST Assured Course',119.00,300,true,'API Testing'),
    (8,'DB-01','SQL Basics Course',89.00,400,true,'Databases'),
    (9,'DB-02','SQL Joins Workshop',69.00,400,true,'Databases'),
    (10,'DB-03','PostgreSQL Course',139.00,250,true,'Databases'),
    (11,'UI-01','Locators Workshop',49.00,350,true,'UI Testing'),
    (12,'API-03','API Contracts Workshop',59.00,350,true,'API Testing'),
    (13,'QA-COURSE-02','Test Design Course',109.00,400,true,'Courses'),
    (14,'QA-COURSE-03','Bug Reporting Workshop',39.00,400,true,'Courses'),
    (15,'BK-01','The Testing Handbook',34.90,80,true,'Books'),
    (16,'BK-02','Clean Test Code',42.50,45,true,'Books'),
    (17,'BK-03','SQL Query Workbook',29.90,60,true,'Books'),
    (18,'BK-04','API Design Notes',37.00,0,true,'Books'),
    (19,'BK-05','TypeScript for Testers',44.00,38,true,'Books'),
    (20,'BK-06','Java for Testers',46.00,33,true,'Books'),
    (21,'BK-07','Exploratory Testing Guide',27.50,3,true,'Books'),
    (22,'BK-08','Agile Testing Stories',24.00,52,true,'Books'),
    (23,'ST-01','Bug Hunter Notebook',9.90,200,true,'Stationery'),
    (24,'ST-02','Test Case Cards',12.50,150,true,'Stationery'),
    (25,'ST-03','Sticker Pack',4.90,600,true,'Stationery'),
    (26,'ST-04','Gel Pen Set',7.50,240,true,'Stationery'),
    (27,'ST-05','Sprint Planner',14.90,90,true,'Stationery'),
    (28,'ST-06','Whiteboard Markers',11.00,0,true,'Stationery'),
    (29,'DK-01','Laptop Stand',39.90,70,true,'Desk'),
    (30,'DK-02','Desk Lamp',32.00,55,true,'Desk'),
    (31,'DK-03','Mechanical Keyboard',89.90,25,true,'Desk'),
    (32,'DK-04','Wireless Mouse',29.90,65,true,'Desk'),
    (33,'DK-05','Desk Mat',19.90,110,true,'Desk'),
    (34,'DK-06','Coffee Mug',12.00,180,true,'Desk'),
    (35,'DK-07','Headphones',79.00,2,true,'Desk'),
    (36,'DK-08','USB-C Hub',45.00,40,false,'Desk'),
    (37,'BK-09','Test Automation Diary',21.00,20,true,'Books'),
    (38,'ST-07','Release Day Calendar',16.00,35,true,'Stationery'),
    (39,'DK-09','Monitor Arm',99.00,12,true,'Desk'),
    (40,'DK-10','Old Webcam',25.00,0,false,'Desk')
  ) AS p(n, sku, name, price, stock, active, category)
  JOIN categories c ON c.name = p.category
  ORDER BY p.n;

  -- 200 orders of the users u-1001 to u-1039. Lower ids order more often.
  INSERT INTO orders (user_id, status, total, created_at, updated_at)
  SELECT
    1001 + floor(39 * power(((i * 37) % 200) / 200.0, 1.6))::int,
    CASE WHEN i % 17 = 0 THEN 'cancelled' WHEN i > 192 THEN 'created' WHEN i > 184 THEN 'paid'
         WHEN i > 174 THEN 'shipped' ELSE 'delivered' END,
    0,
    timestamptz '2026-01-03 08:30:00+00' + i * interval '39 hours 17 minutes',
    timestamptz '2026-01-03 08:30:00+00' + i * interval '39 hours 17 minutes'
  FROM generate_series(1, 200) AS i
  ORDER BY i;

  -- 1 to 3 products per order. The first 60 orders were bought at 10 % less than today's price.
  INSERT INTO order_items (order_id, product_id, quantity, unit_price)
  SELECT o.id, p.id, 1 + (o.id * (k + 2)) % 3,
    CASE WHEN o.id <= 7060 THEN round(p.price * 0.9, 2) ELSE p.price END
  FROM orders o
  CROSS JOIN generate_series(0, 2) AS k
  JOIN products p ON p.id = 1 + (o.id * 7 + k * 11) % 36
  WHERE k <= (o.id * 5 / 3) % 3
  ORDER BY o.id, k;

  UPDATE orders o SET total = s.total
  FROM (SELECT order_id, sum(quantity * unit_price) AS total FROM order_items GROUP BY order_id) s
  WHERE s.order_id = o.id;

  -- Every 13th order has a failed payment before the successful one.
  INSERT INTO payments (order_id, amount, method, status, created_at)
  SELECT o.id, o.total, (ARRAY['visa','mastercard','paypal'])[1 + o.id % 3], a.status, o.created_at + a.after
  FROM orders o
  CROSS JOIN LATERAL (
    SELECT 'failed' AS status, interval '1 minute' AS after WHERE o.id % 13 = 0
    UNION ALL
    SELECT CASE o.status WHEN 'created' THEN 'authorized' WHEN 'cancelled' THEN 'refunded' ELSE 'captured' END, interval '3 minutes'
  ) a
  ORDER BY o.id, a.after;

  -- Reviews only for delivered products. Some have a rating without a comment.
  INSERT INTO reviews (user_id, product_id, rating, comment, created_at)
  SELECT user_id, product_id, rating,
    CASE WHEN (user_id + product_id) % 4 = 0 THEN NULL
         ELSE (ARRAY['Not what I expected.','Too short for the price.','It is okay.','Good and useful.','Excellent, I recommend it.'])[rating] END,
    bought + interval '9 days'
  FROM (
    SELECT o.user_id, i.product_id, min(o.created_at) AS bought,
      (ARRAY[5,4,5,3,4,2,5,4,1,5])[1 + (o.user_id * 3 + i.product_id) % 10] AS rating
    FROM orders o JOIN order_items i ON i.order_id = o.id
    WHERE o.status = 'delivered' AND (o.user_id + i.product_id * 2) % 3 = 0
    GROUP BY o.user_id, i.product_id
  ) r
  ORDER BY bought, user_id, product_id;

  INSERT INTO audit_log (user_id, action, entity, entity_id, details, created_at)
  SELECT user_id, action, entity, entity_id, details, created_at FROM (
    SELECT 1000 AS user_id, 'user.created' AS action, 'user' AS entity, id AS entity_id, jsonb_build_object('email', email) AS details, created_at
    FROM users WHERE id >= 1040
    UNION ALL
    SELECT user_id, 'order.created', 'order', id, jsonb_build_object('total', total), created_at FROM orders WHERE id > 7160
    UNION ALL
    SELECT user_id, 'order.cancelled', 'order', id, '{}', created_at + interval '2 hours' FROM orders WHERE status = 'cancelled'
  ) a
  ORDER BY created_at, entity_id;

  DELETE FROM internal.changes;
  DELETE FROM internal.last_reset;
  INSERT INTO internal.last_reset VALUES (clock_timestamp());
END $$;

RESET ROLE;
