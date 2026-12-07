import pg from "pg";
export class ShardOwnership {
  private db: pg.Client;
  private active = false;
  constructor(
    url: string,
    private app: string,
    private shard: number,
    private count: number,
    onLost: () => void,
  ) {
    this.db = new pg.Client({
      connectionString: url,
      connectionTimeoutMillis: 5000,
      keepAlive: true,
      application_name: "sonata-shard",
    });
    const lost = () => {
      if (this.active) {
        this.active = false;
        onLost();
      }
    };
    this.db.on("end", lost);
    this.db.on("error", lost);
  }
  async claim() {
    await this.db.connect();
    try {
      await this.db.query(
        'INSERT INTO "Deployment" ("appId","shardCount") VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [this.app, this.count],
      );
      const config = await this.db.query(
        'SELECT "shardCount" FROM "Deployment" WHERE "appId"=$1',
        [this.app],
      );
      if (config.rows[0]?.shardCount !== this.count)
        throw Error(
          "Shard count differs from the deployment. Follow the offline reshard procedure.",
        );
      const lock = await this.db.query(
        "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS owned",
        ["owner:" + this.app + ":" + this.shard],
      );
      if (!lock.rows[0]?.owned)
        throw Error("Another worker owns this Discord shard.");
      this.active = true;
    } catch (e) {
      await this.db.end();
      throw e;
    }
  }
  owns(id: string) {
    return (
      this.active &&
      /^\d{1,22}$/.test(id) &&
      Number((BigInt(id) >> 22n) % BigInt(this.count)) === this.shard
    );
  }
  async close() {
    if (this.active) {
      this.active = false;
      await this.db.end();
    }
  }
}
