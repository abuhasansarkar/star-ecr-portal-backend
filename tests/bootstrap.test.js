/**
 * First Super Admin (scripts/bootstrap-platform.js) on a new server. It needs a database without any
 * staff, so it creates its own next to the configured one and drops it afterwards.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { env } from "../src/config/env.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const name = `starpay_bootstrap_test_${Date.now()}`;
const url = new URL(env.DATABASE_URL);
url.pathname = `/${name}`;
let passed = 0;
let failed = 0;
const check = (condition, label, details) => {
  if (condition) passed++;
  else failed++;
  console.log(`${condition ? "✅ PASS" : "❌ FAIL"}: ${label}${condition || details === undefined ? "" : ` -> ${JSON.stringify(details).slice(0, 300)}`}`);
};
const bootstrap = (...args) => {
  const run = spawnSync(process.execPath, ["scripts/bootstrap-platform.js", ...args], { cwd: root, env: { ...process.env, DATABASE_URL: url.href, DB_NAME: name }, encoding: "utf8" });
  return { code: run.status, output: `${run.stdout}${run.stderr}` };
};

const server = new pg.Client({ connectionString: env.DATABASE_URL });
await server.connect();
await server.query(`CREATE DATABASE ${name}`);
const pool = new pg.Pool({ connectionString: url.href });
try {
  await migrate(drizzle(pool), { migrationsFolder: `${root}/drizzle` });
  const staff = async () => (await pool.query(`SELECT u.email,u.name,u.role,u.cvr,u."emailVerified" AS verified,p.role AS platform,p.active FROM platform_members p JOIN "user" u ON u.id=p.user_id`)).rows;
  const addUser = (id, cvr, verified) =>
    pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role,cvr,"createdAt","updatedAt") VALUES($1,$1,$2,$3,'merchant',$4,now(),now())`, [id, `${id}@bootstrap.test`, verified, cvr]);

  check(bootstrap().code === 1 && bootstrap("--email", "not-an-email").code === 1, "wrong arguments are refused");
  await addUser("shop", "12345678", true);
  await addUser("unverified", null, false);
  const shop = bootstrap("--email", "shop@bootstrap.test");
  check(shop.code === 1 && (await staff()).length === 0, "a merchant's own account never becomes staff", shop);
  check(bootstrap("--email", "unverified@bootstrap.test").code === 1 && (await staff()).length === 0, "an existing account must have a verified email");

  const created = bootstrap("--email", "First@Bootstrap.test", "--name", "First Admin");
  const [first] = await staff();
  check(created.code === 0 && first?.email === "first@bootstrap.test" && first.name === "First Admin", "--email creates the first Super Admin on a server without any account", created);
  check(first?.role === "admin" && first.platform === "super_admin" && first.active && first.verified && first.cvr === null, "it is a dedicated staff login without a company", first);
  check(/Forgot password/.test(created.output) && !/password[:=]/i.test(created.output), "no password is printed", created.output);
  const { rows: log } = await pool.query("SELECT action FROM platform_audit_logs");
  check(log.length === 1 && log[0].action === "first_super_admin", "it is written to the audit log", log);

  const second = bootstrap("--email", "second@bootstrap.test");
  const { rowCount: leftover } = await pool.query(`SELECT 1 FROM "user" WHERE email='second@bootstrap.test'`);
  check(second.code === 1 && /already provisioned/.test(second.output) && leftover === 0 && (await staff()).length === 1, "a second run is refused and leaves no account behind", second);
} finally {
  await pool.end();
  await server.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await server.end();
}
console.log(`\n=== BOOTSTRAP SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
process.exit(failed ? 1 : 0);
