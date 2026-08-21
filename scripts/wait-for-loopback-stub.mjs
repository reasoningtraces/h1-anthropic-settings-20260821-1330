const exactUrl = "http://127.0.0.1:43123/health";
if (process.env.ANTHROPIC_BASE_URL !== "http://127.0.0.1:43123") {
  throw new Error("ANTHROPIC_BASE_URL is not the approved loopback URL");
}

let ready = false;
for (let attempt = 0; attempt < 50; attempt += 1) {
  try {
    const response = await fetch(exactUrl, { signal: AbortSignal.timeout(250) });
    if (response.status === 200 && (await response.json()).ok === true) {
      ready = true;
      break;
    }
  } catch {
    // The bounded retry covers only local process startup; it makes no external request.
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}

if (!ready) throw new Error("job-local Anthropic stub did not become ready");
console.log("verified: job-local Anthropic stub is ready on closed loopback");

