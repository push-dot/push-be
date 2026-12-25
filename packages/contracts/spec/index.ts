import { routes as accountRoutes, schemas as accountSchemas } from "./account.ts";
import { routes as signInRoutes, schemas as signInSchemas } from "./sign-in.ts";
import { routes as companiesRoutes, schemas as companiesSchemas } from "./companies.ts";
import { routes as billingRoutes, schemas as billingSchemas } from "./billing.ts";
import { routes as agendaRoutes, schemas as agendaSchemas } from "./agenda.ts";
import { routes as careerRoutes, schemas as careerSchemas } from "./career.ts";
import { routes as projectsRoutes, schemas as projectsSchemas } from "./projects.ts";
import { routes as integrationsRoutes, schemas as integrationsSchemas } from "./integrations.ts";
import { routes as routinesRoutes, schemas as routinesSchemas } from "./routines.ts";
import { routes as codeRoutes, schemas as codeSchemas } from "./code.ts";
import { routes as conversationsRoutes, schemas as conversationsSchemas } from "./conversations.ts";
import { routes as approvalsRoutes, schemas as approvalsSchemas } from "./approvals.ts";
import { routes as documentsRoutes, schemas as documentsSchemas } from "./documents.ts";
import { routes as postingsRoutes, schemas as postingsSchemas } from "./postings.ts";
import { sharedSchemas } from './shared.ts';
import type { Route, Schema } from './shared.ts';
import { routes as socialRoutes, schemas as socialSchemas } from "./social.ts";
import { routes as postsRoutes, schemas as postsSchemas } from "./posts.ts";
import { routes as offersRoutes, schemas as offersSchemas } from "./offers.ts";
import { routes as botsRoutes, schemas as botsSchemas } from "./bots.ts";
import { routes as botApprovalsRoutes, schemas as botApprovalsSchemas } from "./bot-approvals.ts";
import { routes as botChatRoutes, schemas as botChatSchemas } from "./bot-chat.ts";
import { routes as botTranscriptRoutes, schemas as botTranscriptSchemas } from "./bot-transcript.ts";
import { routes as sourcesRoutes, schemas as sourcesSchemas } from "./sources.ts";
import { routes as calendarRoutes, schemas as calendarSchemas } from "./calendar.ts";
import { routes as materialsRoutes, schemas as materialsSchemas } from "./materials.ts";
import { routes as memoriesRoutes, schemas as memoriesSchemas } from "./memories.ts";
import { routes as vaultRoutes, schemas as vaultSchemas } from "./vault.ts";

const areas = [
  { routes: accountRoutes, schemas: accountSchemas },
  { routes: signInRoutes, schemas: signInSchemas },
  { routes: companiesRoutes, schemas: companiesSchemas },
  { routes: billingRoutes, schemas: billingSchemas },
  { routes: agendaRoutes, schemas: agendaSchemas },
  { routes: botsRoutes, schemas: botsSchemas },
  { routes: botApprovalsRoutes, schemas: botApprovalsSchemas },
  { routes: botChatRoutes, schemas: botChatSchemas },
  { routes: botTranscriptRoutes, schemas: botTranscriptSchemas },
  { routes: careerRoutes, schemas: careerSchemas },
  { routes: projectsRoutes, schemas: projectsSchemas },
  { routes: integrationsRoutes, schemas: integrationsSchemas },
  { routes: routinesRoutes, schemas: routinesSchemas },
  { routes: codeRoutes, schemas: codeSchemas },
  { routes: conversationsRoutes, schemas: conversationsSchemas },
  { routes: approvalsRoutes, schemas: approvalsSchemas },
  { routes: documentsRoutes, schemas: documentsSchemas },
  { routes: sourcesRoutes, schemas: sourcesSchemas },
  { routes: calendarRoutes, schemas: calendarSchemas },
  { routes: materialsRoutes, schemas: materialsSchemas },
  { routes: memoriesRoutes, schemas: memoriesSchemas },
  { routes: postingsRoutes, schemas: postingsSchemas },
  { routes: socialRoutes, schemas: socialSchemas },
  { routes: postsRoutes, schemas: postsSchemas },
  { routes: offersRoutes, schemas: offersSchemas },
  { routes: vaultRoutes, schemas: vaultSchemas },
];

export const routes: Array<Route> = areas.flatMap((area) => area.routes);

const entries: Array<[string, Schema]> = [...Object.entries(sharedSchemas), ...areas.flatMap((area) => Object.entries(area.schemas))];
const seen = new Set<string>();
for (const [name] of entries) {
  if (seen.has(name)) {throw new Error(`duplicate schema ${name}`);}
  seen.add(name);
}

export const schemas = Object.fromEntries(entries);
