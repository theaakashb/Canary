const health = document.querySelector<HTMLParagraphElement>("#health");

async function checkHealth(): Promise<void> {
  if (!health) return;
  try {
    const response = await fetch("/api/health");
    const body: unknown = await response.json();
    const status =
      typeof body === "object" && body !== null && "status" in body
        ? String(body.status)
        : "unknown";
    health.textContent = `Health: ${status}`;
  } catch {
    health.textContent = "Health: unavailable";
  }
}

void checkHealth();
