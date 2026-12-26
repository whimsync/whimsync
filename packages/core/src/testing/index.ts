/**
 * Test double for a Redis that is down when a service boots. Reserves a port
 * nothing listens on; `start` makes it forward to the real Redis (`REDIS_URL`).
 */
export function redisStartingLater() {
  const target = new URL(process.env.REDIS_URL as string);
  const reserved = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const { port } = reserved;
  reserved.stop(true);

  let stop = () => {};
  const start = () => {
    const proxy = Bun.listen<{ upstream: Promise<Bun.Socket> }>({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(client) {
          const upstream = Bun.connect({
            hostname: target.hostname,
            port: Number(target.port) || 6379,
            socket: {
              data(_socket, bytes) {
                client.write(bytes);
              },
              close() {
                client.end();
              },
            },
          });
          client.data = { upstream };
        },
        async data(client, bytes) {
          const copy = Uint8Array.from(bytes);
          (await client.data.upstream).write(copy);
        },
        async close(client) {
          (await client.data.upstream).end();
        },
      },
    });
    stop = () => proxy.stop(true);
  };
  // Keep the producer's logical database and credentials through the proxy.
  const proxyUrl = new URL(target);
  proxyUrl.hostname = "127.0.0.1";
  proxyUrl.port = String(port);
  return { url: proxyUrl.href, start, stop: () => stop() };
}
