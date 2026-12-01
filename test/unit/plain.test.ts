import { expect, test } from "vitest";
import { plain, plainError } from "../../src/renderer/chat/plain";

test("text that only looks like JSON stays exactly as written", () => {
  const command = '[ -f "a b.wav" ] && rm "a b.wav"';
  expect(plain(command)).toBe(command);
  const output = '[main 1a2b3c] Fix "kick"';
  expect(plain(output, true)).toBe(output);
  expect(plain('{ echo "hi"; } > out.txt')).toBe('{ echo "hi"; } > out.txt');
});

test("JSON becomes key: value text, one entry per line for output", () => {
  expect(plain('{"tracks":[1,2],"start_bar":9}')).toBe("tracks: 1, 2, start bar: 9");
  expect(plain('{"created":["Pad"],"ok":true}', true)).toBe("created: Pad\nok: true");
});

test("a clipped JSON detail still reads cleanly", () => {
  const clipped = '{"file":"/Users/me/take 1.wav","start_bar":1,"end_bar":9,"note":"very lo…';
  expect(plain(clipped)).toBe("file: /Users/me/take 1.wav, start_bar: 1, end_bar: 9, note: very lo…");
});

test("terminal colour codes are dropped", () => {
  expect(plain("\x1b[31mfailed\x1b[0m")).toBe("failed");
});

test("an error's JSON becomes plain words: its innermost message, or nothing", () => {
  expect(plainError('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'))
    .toBe("API Error: 529 — Overloaded");
  expect(plainError('Request failed: {"code":42,"detail":{"x":1}}')).toBe("Request failed");
  expect(plainError('{"error":{"message":"Rate limited"}}')).toBe("Rate limited");
  expect(plainError('Bad gateway {"type":"err')).toBe("Bad gateway"); // cut short: the JSON part goes
  expect(plainError("The assistant stopped.")).toBe("The assistant stopped.");
  expect(plainError("Couldn't read {file}")).toBe("Couldn't read {file}");
  expect(plainError('{"type":"error"}')).toBe("The assistant reported an error.");
});
