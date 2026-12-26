function validGitHost(host: string): boolean {
  return (
    /^\[[0-9a-f:]+\]$/iu.test(host) ||
    (host.length <= 253 &&
      host
        .split(".")
        .every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label),
        ))
  );
}

export function approvedGitLocator(value: string | null): string | null {
  if (
    !value ||
    value.length > 4096 ||
    /[\s\\\u0000-\u001f\u007f?#]/u.test(value)
  )
    return null;
  if (
    /^[a-z_][a-z0-9_-]{0,63}@[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?:[a-z0-9_~./][a-z0-9_~./-]+$/iu.test(
      value,
    )
  )
    return validGitHost(
      value.slice(value.indexOf("@") + 1, value.indexOf(":")),
    )
      ? value
      : null;
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "ssh:") ||
    !validGitHost(url.hostname) ||
    url.port === "0" ||
    url.pathname.length < 2 ||
    url.password ||
    url.search ||
    url.hash ||
    (url.username &&
      (url.protocol !== "ssh:" ||
        !/^[a-z_][a-z0-9_-]{0,63}$/iu.test(url.username)))
  )
    return null;
  if (url.protocol === "ssh:") url.hostname = url.hostname.toLowerCase();
  if (url.href.length > 4096) return null;
  return url.href;
}
