import type { Route, Schema } from "./shared.ts";
import {
  get, post, patch, del, ok, okPage, obj, arr, str, int, bool, uuid, dateTime, nullable, ref, body, pathParam, pageParams, query,
  enumOf, noContent,
} from "./shared.ts";
import { IMAGE_KEY, id, tag, text } from "./social.ts";

const POST_CATEGORY =enumOf("work", "dev", "daily", "career", "talk", "coffeechat", "marketing");
const author = obj({
  id: str,
  displayName: str,
  employer: bool,
  companyName: nullable(str),
  verifiedCompany: { ...nullable(obj({ name: str })), description: "The author's 재직 인증 badge, as on profiles: null when there is no live verification, the author hid the badge, or no business-verified company links." },
  avatarUrl: { ...nullable(str), description: "The author's profile avatar" },
  logoUrl: { ...nullable(str), description: "The company logo of an employer author; null for personal authors" },
});

export const routes: Array<Route> = [
  get("core", "/api/v1/me/posts", {
    tag,
    summary: "List my posts",
    description: "sort=views orders by view count and sort=comments by comment count, each then newest first. Those two ignore the cursor and answer the first limit rows with hasMore false and nextCursor null.",
    params: [...pageParams, query("sort", { type: "string", enum: ["latest", "views", "comments"], default: "latest" })],
    responses: { 200: okPage(ref("Post")) },
  }),
  get("core", "/api/v1/me/saved-posts", {
    tag,
    summary: "List posts I saved",
    description: "Newest save first. sort=views and sort=comments work as on /me/posts. Posts of an author whose account is being deleted are left out.",
    params: [...pageParams, query("sort", { type: "string", enum: ["latest", "views", "comments"], default: "latest" })],
    responses: { 200: okPage(ref("Post")) },
  }),
  patch("core", "/api/v1/posts/{id}", {
    tag,
    summary: "Edit my post",
    description: "Only the fields sent change; imageKeys replaces the list, and a picture taken out is deleted unless a report names it. editedAt is set only when something really changed. No view is counted and nobody is notified. 400 VALIDATION_ERROR when no field is sent or one is out of the limits of creating, 422 for an unknown category, 403 FORBIDDEN for anyone but the author, 404 when the post does not exist or a block hides it.",
    params: [id],
    body: body(obj({
      category: POST_CATEGORY,
      title: text(1, 100),
      body: text(1, 5000),
      imageKeys: nullable({ type: "array", maxItems: 4, items: IMAGE_KEY }),
    }, [])),
    responses: { 200: ok(ref("Post")) },
  }),
  patch("core", "/api/v1/posts/{id}/comments/{commentId}", {
    tag,
    summary: "Edit my comment",
    description: "The notices of this comment take the new text and keep their time and read state; nobody is notified again. 400 VALIDATION_ERROR for a body that is not 1 to 1000 characters, 403 FORBIDDEN for anyone but the author, 404 when the comment does not exist, is deleted or a block hides it or its post.",
    params: [id, pathParam("commentId")],
    body: body(obj({ body: text(1, 1000) })),
    responses: { 200: ok(ref("Comment")) },
  }),
  del("core", "/api/v1/posts/{id}", {
    tag,
    summary: "Delete my post",
    description: "Its comments, saves and pictures go with it. 403 FORBIDDEN for anyone but the author, 404 when the post does not exist.",
    params: [id],
    responses: { 204: noContent },
  }),
  del("core", "/api/v1/posts/{id}/comments/{commentId}", {
    tag,
    summary: "Delete my comment",
    description: "A comment with replies stays as a place without its text. 403 FORBIDDEN for anyone but the author, 404 for an unknown or already deleted comment or one on another post.",
    params: [id, pathParam("commentId")],
    responses: { 204: noContent },
  }),
  post("core", "/api/v1/posts/{id}/save", {
    tag,
    summary: "Save a post",
    description: "Idempotent. 404 when the post does not exist.",
    params: [id],
    responses: { 204: noContent },
  }),
  del("core", "/api/v1/posts/{id}/save", {
    tag,
    summary: "Remove a saved post",
    description: "Idempotent.",
    params: [id],
    responses: { 204: noContent },
  }),
  get("core", "/api/v1/me/commented-posts", {
    tag,
    summary: "List posts I commented on",
    description: "sort works as on /me/posts.",
    params: [...pageParams, query("sort", { type: "string", enum: ["latest", "views", "comments"], default: "latest" })],
    responses: { 200: okPage(ref("Post")) },
  }),
  get("core", "/api/v1/posts", {
    tag,
    summary: "List posts",
    description: "sort=popular orders by view count and ignores the cursor.",
    params: [
      ...pageParams,
      query("sort", { type: "string", enum: ["latest", "popular"], default: "latest" }),
      query("period", enumOf("week")),
      query("category", POST_CATEGORY),
      query("q", { type: "string", maxLength: 200 }),
    ],
    responses: { 200: okPage(ref("Post")) },
  }),
  post("core", "/api/v1/posts", {
    tag,
    summary: "Create a post",
    body: body(obj({
      category: POST_CATEGORY,
      title: text(1, 100),
      body: text(1, 5000),
      imageKeys: nullable({ type: "array", maxItems: 4, items: IMAGE_KEY }),
    }, ["category", "title", "body"])),
    responses: { 201: ok(ref("Post"), "Created") },
  }),
  get("core", "/api/v1/posts/{id}", {
    tag,
    summary: "Get a post",
    description: "A signed-in reader counts once per post and Korean day, the author never. viewCount in the answer is the count before this read.",
    params: [id],
    responses: { 200: ok(ref("Post")) },
  }),
  get("core", "/api/v1/posts/{id}/comments", {
    tag,
    summary: "List post comments",
    description: "Newest first. A deleted comment that has replies stays with deleted true, a fixed body and an author with empty id and name.",
    params: [id, ...pageParams],
    responses: { 200: okPage(ref("Comment")) },
  }),
  post("core", "/api/v1/posts/{id}/comments", {
    tag,
    summary: "Comment on a post",
    params: [id],
    body: body(obj({ body: text(1, 1000), parentId: nullable(uuid) }, ["body"])),
    responses: { 201: ok(ref("Comment"), "Created") },
  }),
];

export const schemas = {
  Post: obj({
    id: uuid,
    author,
    category: POST_CATEGORY,
    title: str,
    body: str,
    imageUrls: arr(str),
    commentCount: int,
    viewCount: int,
    saved: bool,
    createdAt: dateTime,
    editedAt: nullable(dateTime),
    hidden: bool,
  }),
  Comment: obj({ id: uuid, author, body: str, parentId: nullable(uuid), createdAt: dateTime, editedAt: nullable(dateTime), hidden: bool, deleted: bool }),
} satisfies Record<string, Schema>;
