type State = Record<string, unknown>;

function isState(value: unknown): value is State {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function equal(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => equal(item, b[index]));
  }
  if (isState(a) && isState(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => key in b && equal(a[key], b[key]));
  }
  return a === b;
}

/** The desired values that the device has not reported yet, as in cloud/shadow.py. */
export function computeDelta(desired: State, reported: State): State {
  const delta: State = {};
  for (const [key, value] of Object.entries(desired)) {
    const other = reported[key];
    if (isState(value) && isState(other)) {
      const nested = computeDelta(value, other);
      if (Object.keys(nested).length > 0) delta[key] = nested;
    } else if (!(key in reported) || !equal(value, other)) {
      delta[key] = value;
    }
  }
  return delta;
}
