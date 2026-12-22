// /services/broadcastAudience.js
// Público dos Comunicados/Avisos (EmailDispatch.kind = "broadcast").
//
// O comunicado guarda os FILTROS, não uma lista de empresas: os destinatários são calculados no
// momento do envio, então empresas e usuários cadastrados depois da criação também entram.
// Cada endereço aparece uma única vez, mesmo que esteja em várias empresas ou seja de um usuário.
const { Op } = require("sequelize");
const Company = require("../models/Company");
const User = require("../models/User");

const LIST_FIELDS = { ufs: "uf", regimes: "rule", classi: "classi", situacoes: "status" };
const ID_FIELDS = ["grupoId", "respFiscalId", "respDpId", "respContabilId"];
const EMAIL_REGEX = /^[^\s@,;<>"']+@[^\s@,;<>"']+\.[^\s@,;<>"'.]+$/;

// Valida os filtros recebidos. Lança erro em formato inesperado: ignorar um filtro inválido
// faria o comunicado sair para mais gente do que a pessoa escolheu.
function parseAudienceFilters(raw) {
  let input = raw;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      throw new Error("Filtros de destinatários inválidos.");
    }
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Filtros de destinatários inválidos.");
  }

  const filters = {};
  for (const key of Object.keys(LIST_FIELDS)) {
    const value = input[key] ?? [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v)) {
      throw new Error(`Filtro de destinatários inválido: ${key}.`);
    }
    filters[key] = [...new Set(value)];
  }
  for (const key of ID_FIELDS) {
    const value = input[key];
    if (value === undefined || value === null || value === "") {
      filters[key] = null;
      continue;
    }
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) throw new Error(`Filtro de destinatários inválido: ${key}.`);
    filters[key] = id;
  }
  return filters;
}

function splitEmails(text) {
  return (text || "").split(/[\s,;<>"']+/).filter((part) => part.includes("@"));
}

/**
 * Calcula os destinatários de um comunicado.
 * - recipients: um item por endereço único { email, companyId, userId, name }
 * - invalid: endereços inválidos e empresas sem e-mail { email, companyId, userId, name, reason }
 * - duplicatesRemoved: quantas repetições de endereço foram descartadas
 */
async function resolveBroadcastAudience(rawFilters, includeUsers) {
  const filters = parseAudienceFilters(rawFilters);

  const where = { isArchived: false };
  for (const [key, column] of Object.entries(LIST_FIELDS)) {
    if (filters[key].length > 0) where[column] = { [Op.in]: filters[key] };
  }
  for (const key of ID_FIELDS) {
    if (filters[key]) where[key] = filters[key];
  }

  const [companies, users] = await Promise.all([
    Company.findAll({ where, attributes: ["id", "name", "email"], order: [["name", "ASC"], ["id", "ASC"]] }),
    includeUsers
      ? User.findAll({
          where: { role: { [Op.ne]: "not-validated" } },
          attributes: ["id", "name", "email"],
          order: [["name", "ASC"], ["id", "ASC"]],
        })
      : [],
  ]);

  const byEmail = new Map();
  const invalid = [];
  let duplicatesRemoved = 0;

  const add = (owner, emailText) => {
    const emails = splitEmails(emailText);
    if (emails.length === 0) {
      invalid.push({ ...owner, email: "", reason: "Sem e-mail válido cadastrado." });
      return;
    }
    for (const original of emails) {
      const email = original.toLowerCase();
      if (!EMAIL_REGEX.test(email)) {
        invalid.push({ ...owner, email: original, reason: "Endereço de e-mail inválido." });
      } else if (byEmail.has(email)) {
        duplicatesRemoved++;
      } else {
        byEmail.set(email, { ...owner, email });
      }
    }
  };

  companies.forEach((c) => add({ companyId: c.id, userId: null, name: c.name }, c.email));
  users.forEach((u) => add({ companyId: null, userId: u.id, name: u.name }, u.email));

  return {
    recipients: [...byEmail.values()],
    invalid,
    duplicatesRemoved,
    companiesCount: companies.length,
    usersCount: users.length,
  };
}

module.exports = { parseAudienceFilters, resolveBroadcastAudience };
