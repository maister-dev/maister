/**
 * Builds a `RequestInit` that sends `application/json` when no files are staged
 * and `multipart/form-data` (`payload` JSON part + `files` binary parts) when
 * one or more files are attached.
 */
export function buildMultipartOrJsonInit(
  payload: unknown,
  files: readonly File[],
  extraHeaders?: Record<string, string>,
): RequestInit {
  if (files.length > 0) {
    const formData = new FormData();

    formData.set("payload", JSON.stringify(payload));
    for (const file of files) {
      formData.append("files", file);
    }

    return {
      method: "POST",
      ...(extraHeaders ? { headers: extraHeaders } : {}),
      body: formData,
    };
  }

  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
}
