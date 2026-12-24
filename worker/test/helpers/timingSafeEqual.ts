/** Install the Node-compatible Web Crypto helper used by Worker tests. */
export function installTimingSafeEqualShim(): () => void {
  const original = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value: (a: Uint8Array, b: Uint8Array) =>
      a.length === b.length && a.every((value, index) => value === b[index]),
  });
  return () => {
    if (original) Object.defineProperty(crypto.subtle, "timingSafeEqual", original);
    else Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
  };
}
