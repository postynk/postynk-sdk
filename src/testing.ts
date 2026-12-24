/**
 * A scripted `fetch` for tests: answers in order and records what was sent. An `Error` in the
 * list is a call that fails on the way.
 */
export type Sent = { url: string; method: string; headers: Headers; body: string };

export function fakeFetch(
  answers: ({ status?: number; body?: unknown; headers?: Record<string, string> } | Error)[],
) {
  const sent: Sent[] = [];
  const queue = [...answers];
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const answer = queue.shift();
    if (!answer) throw new Error("fakeFetch: no answer left");
    const body = init?.body;
    sent.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body:
        body instanceof URLSearchParams
          ? body.toString()
          : typeof body === "string"
            ? body
            : body instanceof FormData
              ? `form:${[...body.keys()].join(",")}`
              : body instanceof Uint8Array
                ? `bytes:${body.byteLength}`
                : "",
    });
    if (answer instanceof Error) throw answer;
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status ?? 200,
      headers: answer.headers,
    });
  }) as typeof fetch;
  return { fetch: fetchFake, sent };
}
