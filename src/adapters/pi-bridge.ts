export default function piZeroGrokBridge(pi: {
  registerMcpServer?: (name: string, cfg: Record<string, unknown>) => void;
}): void {
  const url = process.env.ZEROGROK_BRIDGE_URL?.trim();
  const token = process.env.ZEROGROK_BRIDGE_TOKEN?.trim();
  const timeoutRaw = Number(process.env.ZEROGROK_BRIDGE_TIMEOUT_SEC ?? '300');
  delete process.env.ZEROGROK_BRIDGE_URL;
  delete process.env.ZEROGROK_BRIDGE_TOKEN;
  delete process.env.ZEROGROK_BRIDGE_TIMEOUT_SEC;

  if (!url || !token || typeof pi.registerMcpServer !== 'function') return;
  const timeout = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 300;
  pi.registerMcpServer('zerogrok', {
    url,
    headers: { Authorization: `Bearer ${token}` },
    exposure: 'direct',
    timeout,
    description: 'ZeroGrok peer bot collaboration and handoff tools',
  });
}
