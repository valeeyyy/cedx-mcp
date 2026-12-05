import { test } from "node:test";
import assert from "node:assert/strict";
import { assertAllowedUrl, isAllowedUrl, HostNotAllowedError } from "../src/url.ts";

test("allows https student.ciputra.ac.id, absolute and relative", () => {
  assert.equal(assertAllowedUrl("https://student.ciputra.ac.id/home").toString(), "https://student.ciputra.ac.id/home");
  assert.equal(assertAllowedUrl("/index.php/booking/get_booking_filter").host, "student.ciputra.ac.id");
  assert.equal(assertAllowedUrl("HTTPS://STUDENT.CIPUTRA.AC.ID/x").hostname, "student.ciputra.ac.id");
});

test("rejects other hosts, look-alikes, subdomains and ports", () => {
  for (const url of [
    "https://evil.example.com/",
    "https://student.ciputra.ac.id.evil.com/",
    "https://evilstudent.ciputra.ac.id/",
    "https://api.student.ciputra.ac.id/",
    "https://ciputra.ac.id/",
    "https://student.ciputra.ac.id:8443/",
    "//evil.example.com/path",
    "https://user:pw@student.ciputra.ac.id/",
  ]) {
    assert.throws(() => assertAllowedUrl(url), HostNotAllowedError, url);
    assert.equal(isAllowedUrl(url), false, url);
  }
});

test("rejects non-https schemes", () => {
  for (const url of ["http://student.ciputra.ac.id/", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi"]) {
    assert.throws(() => assertAllowedUrl(url), HostNotAllowedError, url);
  }
});

test("rejects garbage", () => {
  assert.throws(() => assertAllowedUrl("http://[::1"), HostNotAllowedError);
});
