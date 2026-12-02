// DhanSutra backend boot (A1.1): start the engine (spawn mode), check /v1/health and Ollama, serve /api.
import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import fstatic from "@fastify/static";
import { BACKEND_DIR, config } from "./config.ts";
import "./db/index.ts";
import { apiRoutes } from "./routes/api.ts";
import { sendError, tokenOf, unaliasRequest } from "./routes/helpers.ts";
import { seedUsers, userForToken } from "./services/auth.ts";
import { audit } from "./services/audit.ts";
import { checkEngine, engine, initEngine, waitForSpawn, engineStatus } from "./services/engine.ts";
import { retryWaiting } from "./services/pipeline.ts";
import { councilAvailability } from "./council/ollama.ts";

export async function buildServer() {
  seedUsers();
  initEngine(config.engine.mode);
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "warn" }, bodyLimit: 5 * 1024 * 1024 });
  await app.register(cors, { origin: true, credentials: true });
  await app.register(multipart, { limits: { fileSize: 200 * 1024 * 1024, files: 50 } });
  app.decorateRequest("user", null);
  app.decorateRequest("token", null);
  app.addHook("onRequest", async (req) => {
    req.token = tokenOf(req);
    req.user = userForToken(req.token ?? undefined);
  });
  app.addHook("preHandler", async (req) => unaliasRequest(req));
  app.setErrorHandler((err, _req, reply) => sendError(reply, err));
  await app.register(apiRoutes, { prefix: "/api" });
  const dist = path.resolve(BACKEND_DIR, "..", "frontend", "dist");
  if (fs.existsSync(dist)) {
    await app.register(fstatic, { root: dist, wildcard: false });
    app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api") ? reply.code(404).send({ error: "Not found" }) : reply.sendFile("index.html")));
  }
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]).replace(/\.ts$/, "") === path.resolve(BACKEND_DIR, "src", "index").replace(/\.ts$/, "")) {
  const app = await buildServer();
  await app.listen({ port: config.port, host: "127.0.0.1" });
  console.log(`DhanSutra backend on http://127.0.0.1:${config.port}  (engine mode: ${config.engine.mode})`);
  await waitForSpawn();
  const st = await checkEngine();
  console.log(st.online ? `Engine online: ${st.engine_version} (contract ${st.contract_version}${st.rules_only ? ", rules only" : ""})` : `Engine offline: ${st.error} — uploads are hashed and queued`);
  const c = await councilAvailability();
  console.log(c.ollama ? `Ollama: ${c.ready ? "ready" : "models missing: " + c.roles.filter((r) => !r.available).map((r) => r.model).join(", ")}` : `Ollama not reachable at ${config.ollama.url}: AI Council shows "unavailable"`);
  audit(null, "system.boot", { detail: { engine_mode: config.engine.mode, engine_online: st.online, ollama: c.ollama } });
  setInterval(() => { void retryWaiting(); if (!engineStatus().online) void checkEngine(); }, 10000).unref();
  // the engine is our child process in spawn mode: stop it with us (Windows does not do this on its own)
  const stop = async () => { await app.close(); await engine().close?.(); process.exit(0); };
  process.on("exit", () => { void engine().close?.(); });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
