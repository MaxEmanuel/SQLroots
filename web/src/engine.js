// DuckDB-Wasm in a web worker. Statements run one after the other; run() can be cancelled.
import * as duckdb from "@duckdb/duckdb-wasm";
import wasm from "@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url";
import workerUrl from "@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url";
import { rows } from "./queries.js";

export class Cancelled extends Error {}

export async function openEngine(onProgress) {
  const worker = new Worker(workerUrl);
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
  await new Promise((resolve, reject) => {
    worker.addEventListener("error", () => reject(new Error("The DuckDB worker could not be loaded.")));
    db.instantiate(new URL(wasm, location.href).href, null, (p) => onProgress(p.bytesLoaded, p.bytesTotal))
      .then(resolve, reject);
  });
  const connection = await db.connect();
  // Everything needed is built in, so nothing has to be fetched from the extension repository.
  await connection.query("SET autoinstall_known_extensions = false; SET autoload_known_extensions = false");

  let queue = Promise.resolve();
  let cancelled = false, pending = false;
  const enqueue = (job) => (queue = queue.catch(() => {}).then(job));

  return {
    version: await db.getVersion(),
    query: (sql) => enqueue(async () => rows(await connection.query(sql))),
    // For statements that may take long: executed in slices, so that cancel() gets through.
    run: (sql) => enqueue(async () => {
      cancelled = false;
      pending = true;
      try {
        for await (const _ of await connection.send(sql));
      } catch (error) {
        throw cancelled ? new Cancelled() : error;
      } finally {
        pending = false;
      }
      if (cancelled) throw new Cancelled();
    }),
    cancel() {
      if (!pending) return;
      cancelled = true;
      return connection.cancelSent();
    },
    // Reads a CSV file into table eingabe.
    load: (file) => enqueue(async () => {
      const name = "eingabe.csv";
      await db.dropFile(name).catch(() => {});
      await db.registerFileBuffer(name, new Uint8Array(await file.arrayBuffer()));
      try {
        await connection.query(`CREATE OR REPLACE TABLE eingabe AS
          FROM read_csv('${name}', sample_size = -1, nullstr = ['', 'NA', 'N/A', 'NaN', 'nan', 'NULL', 'null', '?'])`);
      } finally {
        await db.dropFile(name);
      }
    }),
  };
}
