/** Bodies that no form reader can read: name, content type, body. */
export const BAD_FORMS: Array<[string, string, string]> = [
  ["a JSON body", "application/json", "{\"file\":\"x\"}"],
  ["a multipart header without a boundary", "multipart/form-data", "--x--"],
  ["a broken multipart body", "multipart/form-data; boundary=x", "--x\r\nContent-Disposition: form-data"],
];
