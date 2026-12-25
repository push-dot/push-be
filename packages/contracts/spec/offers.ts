import type { Route, Schema } from "./shared.ts";
import {
  get, post, del, ok, okPage, obj, str, int, bool, uuid, dateTime, date, nullable, ref, body, pathParam, pageParams, query, enumOf,
  noContent,
} from "./shared.ts";
import { id, tag, text } from "./social.ts";

const person =obj({ id: str, displayName: str });
const offerParty = obj({
  id: str,
  displayName: str,
  kind: enumOf("PERSON", "COMPANY"),
  companyName: nullable(str),
  headline: str,
  avatarUrl: nullable(str),
});

export const routes: Array<Route> = [
  post("core", "/api/v1/profiles/{id}/offer", {
    tag,
    summary: "Send an offer to a profile",
    description: "403 when the profile is not open to offers, 409 when an offer was already sent. postingId must belong to the sender's company and have closed_at null. A DRAFT with no closed_at is accepted. A private profile is 404, and so is one behind a block, whichever side made it. 403 COMPANY_NOT_VERIFIED when a personal sender outside a company has no live company mail verification; this check runs before the profile and open-to-offers checks.",
    params: [id],
    body: body(obj({ message: text(1, 500), postingId: nullable(uuid) }, ["message"])),
    responses: { 201: ok(ref("Offer"), "Created") },
  }),
  get("core", "/api/v1/me/offers", {
    tag,
    summary: "List my offers",
    description: "Archived offers and offers whose other party the caller blocked are left out, and total counts the same filters.",
    params: [
      { name: "box", in: "query", required: true, schema: enumOf("received", "sent") },
      query("archived", enumOf("0", "1"), "1 lists only the offers the caller archived. 0 or absent lists the rest. Any other value is 400."),
      ...pageParams,
    ],
    responses: { 200: okPage(ref("Offer")) },
  }),
  get("core", "/api/v1/me/offers/{id}", {
    tag,
    summary: "Get an offer",
    description: "When the recipient opens a SENT offer it becomes READ.",
    params: [id],
    responses: { 200: ok(ref("Offer")) },
  }),
  post("core", "/api/v1/me/offers/{id}/accept", {
    tag,
    summary: "Accept an offer",
    description: "Recipient only. Anyone else is 403 FORBIDDEN. 409 when the offer is not SENT or READ. A non-empty reply is stored as the first offer message.",
    params: [id],
    body: body(obj({ reply: nullable(text(1, 2000)) }, []), false),
    responses: { 200: ok(ref("Offer")) },
  }),
  post("core", "/api/v1/me/offers/{id}/decline", {
    tag,
    summary: "Decline an offer",
    description: "Recipient only. Anyone else is 403 FORBIDDEN. 409 when the offer is not SENT or READ.",
    params: [id],
    responses: { 200: ok(ref("Offer")) },
  }),
  post("core", "/api/v1/me/offers/{id}/archive", {
    tag,
    summary: "Archive an offer",
    description: "Either party. Archiving is per user and idempotent: archiving again keeps the first archivedAt. Anyone else is 404.",
    params: [id],
    responses: { 200: ok(ref("Offer")) },
  }),
  post("core", "/api/v1/me/offers/{id}/unarchive", {
    tag,
    summary: "Unarchive an offer",
    description: "Either party. Idempotent. archivedAt is null in the response. Anyone else is 404.",
    params: [id],
    responses: { 200: ok(ref("Offer")) },
  }),
  post("core", "/api/v1/me/offers/{id}/report", {
    tag,
    summary: "Report an offer",
    description: "Either party reports the other. Stored for review, no automatic action. Reporting again adds another report. Anyone else is 404.",
    params: [id],
    body: body(obj({ reason: nullable(text(1, 500)) }, []), false),
    responses: { 204: noContent },
  }),
  get("core", "/api/v1/me/blocks", {
    tag,
    summary: "List users I blocked",
    description: "Newest first.",
    params: [...pageParams],
    responses: { 200: okPage(ref("BlockedUser")) },
  }),
  post("core", "/api/v1/me/blocks", {
    tag,
    summary: "Block a user",
    description: "400 when userId is the caller, 404 when the user does not exist. Idempotent. A block works both ways until it is taken back: neither reads the other's posts, comments or profile, finds them, follows them, offers to them or notifies them (404 as for something that does not exist). The follows between the two are deleted and do not come back. The caller alone still gets GET /profiles/{id} of the blocked user, with blocked true and only the name and picture. Offers between the two are gone for both, in the lists, by address and in old notices, until the unblock; the one who blocked can still report them. Applications between a company and a person are not touched.",
    body: body(obj({ userId: uuid })),
    responses: { 204: noContent },
  }),
  del("core", "/api/v1/me/blocks/{userId}", {
    tag,
    summary: "Unblock a user",
    description: "Idempotent.",
    params: [pathParam("userId")],
    responses: { 204: noContent },
  }),
  get("core", "/api/v1/me/offers/{id}/messages", {
    tag,
    summary: "List offer messages",
    description: "Newest first.",
    params: [id, ...pageParams],
    responses: { 200: okPage(ref("OfferMessage")) },
  }),
  post("core", "/api/v1/me/offers/{id}/messages", {
    tag,
    summary: "Send an offer message",
    description: "409 unless the offer is ACCEPTED. 404 across a block.",
    params: [id],
    body: body(obj({ body: text(1, 2000) })),
    responses: { 201: ok(ref("OfferMessage"), "Created") },
  }),
];

export const schemas = {
  Offer: obj({
    id: uuid,
    sender: offerParty,
    recipient: offerParty,
    message: str,
    posting: nullable(obj({
      id: uuid,
      title: str,
      company: str,
      imageUrl: nullable(str),
      location: str,
      careerMin: int,
      careerMax: nullable(int),
      deadline: nullable(date),
    })),
    status: enumOf("SENT", "READ", "ACCEPTED", "DECLINED"),
    readAt: nullable(dateTime),
    respondedAt: { ...nullable(dateTime), description: "When the recipient accepted or declined. Null while open, and for offers answered before this was recorded." },
    canSend: { ...bool, description: "Whether POST /me/offers/{id}/messages would succeed for the caller: status ACCEPTED, and the sender is a member of the company the offer was sent for (a personal account's offer without a company needs no membership)." },
    createdAt: dateTime,
    archivedAt: { ...nullable(dateTime), description: "When the caller archived this offer. Null when not archived. Per caller." },
  }, ["id", "sender", "recipient", "message", "posting", "status", "readAt", "respondedAt", "canSend", "createdAt"]),
  BlockedUser: obj({ user: person, createdAt: dateTime }),
  OfferMessage: obj({ id: uuid, offerId: uuid, sender: person, body: str, createdAt: dateTime }),
} satisfies Record<string, Schema>;
