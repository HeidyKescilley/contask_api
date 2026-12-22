// /controllers/EmailDispatchController.js
const fs = require("fs");
const path = require("path");
const { Op } = require("sequelize");
const EmailDispatch = require("../models/EmailDispatch");
const EmailDispatchRun = require("../models/EmailDispatchRun");
const EmailDispatchRunRecipient = require("../models/EmailDispatchRunRecipient");
const Company = require("../models/Company");
const User = require("../models/User");
const { encrypt } = require("../helpers/crypto");
const { computeNextRun } = require("../utils/nextRun");
const { enqueueDispatch, cancelPendingForDispatch } = require("../services/emailDispatchSender");
const { parseAudienceFilters, resolveBroadcastAudience } = require("../services/broadcastAudience");
const logger = require("../logger/logger");

// Pixel PNG 1x1 transparente, servido pelo endpoint de rastreio de abertura
const TRACKING_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function serializeDispatch(dispatch) {
  const json = dispatch.toJSON();
  delete json.fromPasswordEncrypted;
  return json;
}

function toIntOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = parseInt(value, 10);
  return Number.isNaN(n) ? null : n;
}

function removeSignatureFile(filename) {
  if (!filename) return;
  const filePath = path.join(__dirname, "..", "public", "signatures", filename);
  fs.unlink(filePath, (err) => {
    if (err && err.code !== "ENOENT") {
      logger.error(`[EmailDispatch] Falha ao remover imagem de assinatura ${filename}: ${err.message}`);
    }
  });
}

function validateScheduleFields(body) {
  if (body.mode !== "automatic") return null;
  if (!body.scheduleFrequency) return "Periodicidade é obrigatória para automações automáticas.";
  if (body.scheduleHour === null || body.scheduleHour === undefined) {
    return "Horário é obrigatório para automações automáticas.";
  }
  if (body.scheduleFrequency === "weekly" && body.scheduleDayOfWeek === null) {
    return "Dia da semana é obrigatório para periodicidade semanal.";
  }
  if (
    (body.scheduleFrequency === "monthly" || body.scheduleFrequency === "yearly") &&
    body.scheduleDayOfMonth === null
  ) {
    return "Dia do mês é obrigatório para periodicidade mensal/anual.";
  }
  if (body.scheduleFrequency === "yearly" && body.scheduleMonth === null) {
    return "Mês é obrigatório para periodicidade anual.";
  }
  return null;
}

// O mesmo endereço pode representar várias empresas (ou um usuário, sem empresa nenhuma),
// então não existe uma razão social certa para colocar em um comunicado.
function validateBroadcastContent({ subject, bodyContent }) {
  if (`${subject} ${bodyContent}`.includes("{{{RAZAO_SOCIAL}}}")) {
    return "A variável Razão Social não pode ser usada em comunicados: cada pessoa recebe um único e-mail, mesmo respondendo por várias empresas.";
  }
  return null;
}

const isTrue = (value) => value === true || value === "true";

module.exports = class EmailDispatchController {
  static async create(req, res) {
    try {
      const {
        name,
        mode,
        subject,
        bodyFormat,
        bodyContent,
        fromEmail,
        fromPassword,
        fromName,
        ccEmail,
      } = req.body;

      if (!name || !mode || !subject || !bodyFormat || !bodyContent || !fromEmail || !fromPassword || !fromName) {
        return res.status(400).json({ message: "Preencha todos os campos obrigatórios." });
      }

      const payload = {
        name,
        mode,
        subject,
        bodyFormat,
        bodyContent,
        fromEmail,
        fromName,
        ccEmail: ccEmail || null,
        fromPasswordEncrypted: encrypt(fromPassword),
        signatureImagePath: req.file ? req.file.filename : null,
        bodySourceMode: req.body.bodySourceMode === "import" ? "import" : "editor",
        scheduleFrequency: mode === "automatic" ? req.body.scheduleFrequency : null,
        scheduleDayOfWeek: toIntOrNull(req.body.scheduleDayOfWeek),
        scheduleDayOfMonth: toIntOrNull(req.body.scheduleDayOfMonth),
        scheduleMonth: toIntOrNull(req.body.scheduleMonth),
        scheduleHour: toIntOrNull(req.body.scheduleHour),
        scheduleMinute: toIntOrNull(req.body.scheduleMinute) ?? 0,
        createdById: req.user.id,
        kind: req.body.kind === "broadcast" ? "broadcast" : "automation",
      };

      let validationError = validateScheduleFields(payload);
      if (payload.kind === "broadcast") {
        payload.ccEmail = null;
        payload.includeUsers = isTrue(req.body.includeUsers);
        validationError = validationError || validateBroadcastContent(payload);
        try {
          payload.audienceFilters = parseAudienceFilters(req.body.audienceFilters);
        } catch (err) {
          validationError = validationError || err.message;
        }
      }
      if (validationError) {
        if (req.file) removeSignatureFile(req.file.filename);
        return res.status(400).json({ message: validationError });
      }

      if (payload.mode === "automatic") {
        payload.nextRunAt = computeNextRun(payload, new Date());
      }

      const dispatch = await EmailDispatch.create(payload);

      if (dispatch.kind === "automation" && req.body.companyIds) {
        const companyIds = JSON.parse(req.body.companyIds);
        await dispatch.setCompanies(companyIds);
      }

      logger.info(`[EmailDispatch] Automação "${dispatch.name}" (id ${dispatch.id}) criada por ${req.user.email}.`);
      return res.status(201).json(serializeDispatch(dispatch));
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao criar automação: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async update(req, res) {
    try {
      const dispatch = await EmailDispatch.findByPk(req.params.id);
      if (!dispatch) return res.status(404).json({ message: "Automação não encontrada." });

      const {
        name,
        mode,
        subject,
        bodyFormat,
        bodyContent,
        fromEmail,
        fromPassword,
        fromName,
        isActive,
      } = req.body;

      const payload = {
        name: name ?? dispatch.name,
        mode: mode ?? dispatch.mode,
        subject: subject ?? dispatch.subject,
        bodyFormat: bodyFormat ?? dispatch.bodyFormat,
        bodyContent: bodyContent ?? dispatch.bodyContent,
        bodySourceMode: req.body.bodySourceMode === "import" ? "import" : "editor",
        fromEmail: fromEmail ?? dispatch.fromEmail,
        fromName: fromName ?? dispatch.fromName,
        ccEmail: req.body.ccEmail !== undefined ? (req.body.ccEmail || null) : dispatch.ccEmail,
        scheduleFrequency: (mode ?? dispatch.mode) === "automatic"
          ? req.body.scheduleFrequency ?? dispatch.scheduleFrequency
          : null,
        scheduleDayOfWeek: req.body.scheduleDayOfWeek !== undefined ? toIntOrNull(req.body.scheduleDayOfWeek) : dispatch.scheduleDayOfWeek,
        scheduleDayOfMonth: req.body.scheduleDayOfMonth !== undefined ? toIntOrNull(req.body.scheduleDayOfMonth) : dispatch.scheduleDayOfMonth,
        scheduleMonth: req.body.scheduleMonth !== undefined ? toIntOrNull(req.body.scheduleMonth) : dispatch.scheduleMonth,
        scheduleHour: req.body.scheduleHour !== undefined ? toIntOrNull(req.body.scheduleHour) : dispatch.scheduleHour,
        scheduleMinute: req.body.scheduleMinute !== undefined ? toIntOrNull(req.body.scheduleMinute) : dispatch.scheduleMinute,
      };

      if (isActive !== undefined) payload.isActive = isActive === "true" || isActive === true;

      if (fromPassword) payload.fromPasswordEncrypted = encrypt(fromPassword);

      if (req.file) {
        payload.signatureImagePath = req.file.filename;
      }

      let validationError = validateScheduleFields(payload);
      if (dispatch.kind === "broadcast") {
        payload.ccEmail = null;
        if (req.body.includeUsers !== undefined) payload.includeUsers = isTrue(req.body.includeUsers);
        validationError = validationError || validateBroadcastContent(payload);
        if (req.body.audienceFilters !== undefined) {
          try {
            payload.audienceFilters = parseAudienceFilters(req.body.audienceFilters);
          } catch (err) {
            validationError = validationError || err.message;
          }
        }
      }
      if (validationError) {
        if (req.file) removeSignatureFile(req.file.filename);
        return res.status(400).json({ message: validationError });
      }

      payload.nextRunAt = payload.mode === "automatic" ? computeNextRun(payload, new Date()) : null;

      // Toda edição exige nova aprovação de um administrador antes de voltar a rodar
      // (manual ou automaticamente) — evita que uma alteração (credenciais, empresas,
      // conteúdo, agendamento) passe a valer sem revisão.
      payload.isApproved = false;
      payload.approvedById = null;
      payload.approvedAt = null;

      const previousSignature = dispatch.signatureImagePath;
      await dispatch.update(payload);
      if (req.file) removeSignatureFile(previousSignature);

      if (dispatch.kind === "automation" && req.body.companyIds) {
        const companyIds = JSON.parse(req.body.companyIds);
        await dispatch.setCompanies(companyIds);
      }

      logger.info(`[EmailDispatch] Automação "${dispatch.name}" (id ${dispatch.id}) atualizada por ${req.user.email}.`);
      return res.status(200).json(serializeDispatch(dispatch));
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao atualizar automação ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  // Mostra quem receberia um comunicado com os filtros informados. Não envia nem grava nada.
  static async previewAudience(req, res) {
    let filters;
    try {
      filters = parseAudienceFilters(req.body.filters);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
    try {
      return res.status(200).json(await resolveBroadcastAudience(filters, isTrue(req.body.includeUsers)));
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao calcular destinatários do comunicado: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async list(req, res) {
    try {
      const dispatches = await EmailDispatch.findAll({
        include: [
          { model: Company, as: "companies", attributes: ["id"], through: { attributes: [] } },
          { model: User, as: "approvedBy", attributes: ["id", "name"] },
          {
            model: EmailDispatchRun,
            as: "runs",
            attributes: ["id", "status", "startedAt", "finishedAt", "successCount", "failureCount", "totalRecipients"],
            separate: true,
            limit: 1,
            order: [["startedAt", "DESC"]],
          },
        ],
        order: [["createdAt", "DESC"]],
      });
      return res.status(200).json(dispatches.map(serializeDispatch));
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao listar automações: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async getOne(req, res) {
    try {
      const dispatch = await EmailDispatch.findByPk(req.params.id, {
        include: [
          { model: Company, as: "companies", attributes: ["id"], through: { attributes: [] } },
          { model: User, as: "approvedBy", attributes: ["id", "name"] },
        ],
      });
      if (!dispatch) return res.status(404).json({ message: "Automação não encontrada." });
      return res.status(200).json(serializeDispatch(dispatch));
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao obter automação ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async remove(req, res) {
    try {
      const dispatch = await EmailDispatch.findByPk(req.params.id);
      if (!dispatch) return res.status(404).json({ message: "Automação não encontrada." });

      removeSignatureFile(dispatch.signatureImagePath);
      await dispatch.setCompanies([]);
      await dispatch.destroy();

      logger.info(`[EmailDispatch] Automação ${req.params.id} excluída por ${req.user.email}.`);
      return res.status(200).json({ message: "Automação excluída com sucesso." });
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao excluir automação ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async setCompanies(req, res) {
    try {
      const { companyIds } = req.body;
      if (!Array.isArray(companyIds)) {
        return res.status(400).json({ message: "companyIds deve ser um array." });
      }
      const dispatch = await EmailDispatch.findByPk(req.params.id);
      if (!dispatch) return res.status(404).json({ message: "Automação não encontrada." });

      await dispatch.setCompanies(companyIds);
      return res.status(200).json({ message: "Empresas atualizadas com sucesso.", count: companyIds.length });
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao atualizar empresas da automação ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async approve(req, res) {
    try {
      const dispatch = await EmailDispatch.findByPk(req.params.id);
      if (!dispatch) return res.status(404).json({ message: "Automação não encontrada." });

      await dispatch.update({
        isApproved: true,
        approvedById: req.user.id,
        approvedAt: new Date(),
      });

      logger.info(`[EmailDispatch] Automação "${dispatch.name}" (id ${dispatch.id}) aprovada por ${req.user.email}.`);
      return res.status(200).json(serializeDispatch(dispatch));
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao aprovar automação ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async runNow(req, res) {
    try {
      const dispatch = await EmailDispatch.findByPk(req.params.id);
      if (!dispatch) return res.status(404).json({ message: "Automação não encontrada." });

      if (!dispatch.isApproved) {
        return res.status(403).json({
          message: "Esta automação ainda não foi aprovada por um administrador e não pode ser executada.",
        });
      }

      if (dispatch.isArchived) {
        return res.status(400).json({ message: "Automação arquivada não pode ser executada. Desarquive-a primeiro." });
      }

      try {
        await enqueueDispatch(dispatch.id, { triggerType: "manual", triggeredById: req.user.id });
      } catch (err) {
        if (err.code === "ALREADY_RUNNING") return res.status(409).json({ message: err.message });
        if (err.code === "ARCHIVED" || err.code === "NO_RECIPIENTS") return res.status(400).json({ message: err.message });
        throw err;
      }

      logger.info(`[EmailDispatch] Execução manual da automação "${dispatch.name}" (id ${dispatch.id}) enfileirada por ${req.user.email}.`);
      return res.status(202).json({
        message: "Envio enfileirado. Os e-mails saem em lotes, respeitando o limite por hora; acompanhe o andamento no histórico desta automação.",
      });
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao iniciar execução manual ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async archive(req, res) {
    try {
      const dispatch = await EmailDispatch.findByPk(req.params.id);
      if (!dispatch) return res.status(404).json({ message: "Automação não encontrada." });

      await dispatch.update({ isArchived: true, archivedAt: new Date() });
      await cancelPendingForDispatch(dispatch.id);

      logger.info(`[EmailDispatch] Automação "${dispatch.name}" (id ${dispatch.id}) arquivada por ${req.user.email}.`);
      return res.status(200).json(serializeDispatch(dispatch));
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao arquivar automação ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async unarchive(req, res) {
    try {
      const dispatch = await EmailDispatch.findByPk(req.params.id);
      if (!dispatch) return res.status(404).json({ message: "Automação não encontrada." });

      const updates = { isArchived: false, archivedAt: null };
      // Recalcula a próxima execução: o nextRunAt guardado pode estar no passado e dispararia um envio na hora
      if (dispatch.mode === "automatic") updates.nextRunAt = computeNextRun(dispatch, new Date());
      await dispatch.update(updates);

      logger.info(`[EmailDispatch] Automação "${dispatch.name}" (id ${dispatch.id}) desarquivada por ${req.user.email}.`);
      return res.status(200).json(serializeDispatch(dispatch));
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao desarquivar automação ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async listRuns(req, res) {
    try {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);

      const { rows, count } = await EmailDispatchRun.findAndCountAll({
        where: { dispatchId: req.params.id },
        include: [{ model: User, as: "triggeredBy", attributes: ["id", "name"] }],
        order: [["startedAt", "DESC"]],
        limit,
        offset: (page - 1) * limit,
      });

      return res.status(200).json({ runs: rows, total: count, page, limit });
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao listar histórico da automação ${req.params.id}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async getRunDetail(req, res) {
    try {
      const run = await EmailDispatchRun.findByPk(req.params.runId, {
        include: [
          { model: EmailDispatch, as: "dispatch", attributes: ["id", "name", "kind", "subject", "fromEmail", "fromName"] },
          { model: User, as: "triggeredBy", attributes: ["id", "name"] },
          {
            model: EmailDispatchRunRecipient,
            as: "recipients",
            include: [
              { model: Company, as: "company", attributes: ["id", "name", "num", "email"] },
              { model: User, as: "user", attributes: ["id", "name"] },
            ],
            separate: true,
            order: [["id", "ASC"]],
          },
        ],
      });
      if (!run) return res.status(404).json({ message: "Execução não encontrada." });
      return res.status(200).json(run);
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao obter detalhe da execução ${req.params.runId}: ${error.message}`);
      return res.status(500).json({ message: error.message });
    }
  }

  static async trackOpen(req, res) {
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    try {
      const recipient = await EmailDispatchRunRecipient.findOne({
        where: { trackingToken: req.params.token },
      });
      if (recipient) {
        await recipient.update({
          openedAt: recipient.openedAt || new Date(),
          lastOpenedAt: new Date(),
          openCount: recipient.openCount + 1,
          lastOpenIp: req.ip,
          lastOpenUserAgent: req.headers["user-agent"] || null,
        });
      }
    } catch (error) {
      logger.error(`[EmailDispatch] Erro ao registrar abertura (token ${req.params.token}): ${error.message}`);
    }
    return res.status(200).send(TRACKING_PIXEL);
  }
};
