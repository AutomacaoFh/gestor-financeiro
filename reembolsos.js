(function (ambiente, criar) {
  "use strict";
  const api = criar();
  if (typeof module === "object" && module.exports) module.exports = api;
  else ambiente.gestorReembolsos = api;
})(globalThis, function () {
  "use strict";

  const PAGADORES = ["Felipe", "Bruna"];
  const SITUACOES = ["a_conciliar", "pendente", "dispensado"];
  const TIPOS = { receita: "Receita", despesa: "Despesa", reembolso: "Reembolso", aporte: "Aporte" };
  const DATA = /^\d{4}-\d{2}-\d{2}$/;
  const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  const MAX_CENTAVOS = 99_999_999_999_999;
  const dataSaoPaulo = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit"
  });

  function hoje(data = new Date()) {
    const partes = Object.fromEntries(dataSaoPaulo.formatToParts(data).map(p => [p.type, p.value]));
    return `${partes.year}-${partes.month}-${partes.day}`;
  }

  function dataValida(valor) {
    if (typeof valor !== "string" || !DATA.test(valor) || valor < "1900-01-01") return false;
    const data = new Date(valor + "T00:00:00Z");
    return Number.isFinite(data.getTime()) && data.toISOString().slice(0, 10) === valor;
  }

  /** Converte valor monetário de entrada em centavos exatos; null indica formato inválido. */
  function centavos(valor) {
    const decimal = String(valor ?? "").trim().replace(",", ".");
    if (!/^-?\d+(?:\.\d{1,2})?$/.test(decimal)) return null;
    const [inteiro, fracao = ""] = decimal.replace(/^-/, "").split(".");
    const total = Number(inteiro) * 100 + Number(fracao.padEnd(2, "0"));
    return Number.isSafeInteger(total) && total <= MAX_CENTAVOS
      ? (decimal.startsWith("-") ? -total : total) : null;
  }

  function valorLegadoEmCentavos(valor) {
    // Se a base antiga aceitar mais casas, a exibição monetária e o limite usam centavos.
    return centavos(valor) ?? centavos(Number(valor).toFixed(2)) ?? 0;
  }

  function ePessoal(item) {
    return item?.tipo === "despesa" && PAGADORES.includes(item.pagoPor);
  }

  function situacaoInicial(item, estado) {
    return item.novo === true && item.data >= estado.dia_marco ? "pendente" : "a_conciliar";
  }

  function afetaCaixa(item, abertura, ate = hoje()) {
    if (!abertura || item.cancelado_em || item.data < abertura.data || item.data > ate) return false;
    return item.tipo === "receita" || item.tipo === "aporte" || item.tipo === "reembolso"
      || (item.tipo === "despesa" && item.pagoPor === "Empresa");
  }

  /** Separa pendências confirmadas e por conciliar e calcula o caixa a partir da abertura. */
  function calcular(lancamentos, estado, ate = hoje()) {
    const pagos = new Map();
    const comHistorico = new Set();
    const substituidos = new Set();
    const despesas = new Map();
    const pendencias = { Felipe: 0, Bruna: 0 };
    let aConciliar = 0;
    let semPagador = 0;
    const abertura = estado.abertura;
    let caixa = abertura ? valorLegadoEmCentavos(abertura.valor) : null;

    for (const movimento of estado.movimentos) {
      if (movimento.substitui_id) substituidos.add(movimento.substitui_id);
      if (movimento.tipo === "reembolso") {
        comHistorico.add(movimento.despesa_id);
        if (!movimento.cancelado_em) {
          const jaPago = pagos.get(movimento.despesa_id) || 0;
          pagos.set(movimento.despesa_id, jaPago + valorLegadoEmCentavos(movimento.valor));
        }
      }
      if (afetaCaixa(movimento, abertura, ate)) {
        caixa += (movimento.tipo === "aporte" ? 1 : -1) * valorLegadoEmCentavos(movimento.valor);
      }
    }
    for (const item of lancamentos) {
      if (afetaCaixa(item, abertura, ate)) {
        caixa += (item.tipo === "receita" ? 1 : -1) * valorLegadoEmCentavos(item.valor);
      }
      if (abertura && item.tipo === "despesa" && !item.pagoPor
          && item.data >= abertura.data && item.data <= ate) semPagador++;
      if (!ePessoal(item)) continue;
      const conciliacao = Object.hasOwn(estado.conciliacoes, item.id) ? estado.conciliacoes[item.id] : null;
      const situacao = conciliacao || situacaoInicial(item, estado);
      const pago = pagos.get(item.id) || 0;
      const restante = Math.max(0, valorLegadoEmCentavos(item.valor) - pago);
      despesas.set(item.id, { item, conciliacao, situacao, restante, pago, vinculado: comHistorico.has(item.id) });
      if (item.data <= ate && restante > 0) {
        if (situacao === "a_conciliar") aConciliar++;
        if (situacao === "pendente") pendencias[item.pagoPor] += restante;
      }
    }
    return { caixa, despesas, pendencias, aConciliar, semPagador, substituidos };
  }

  function normalizarLancamento(item) {
    if (!item || typeof item !== "object") throw new Error("Há um lançamento inválido no arquivo.");
    const { tipo, data } = item;
    const id = typeof item.id === "string" ? item.id : (Number.isSafeInteger(item.id) ? String(item.id) : "");
    const valor = centavos(item.valor);
    const descricao = item.descricao;
    const categoria = item.categoria;
    const pagoPor = item.pagoPor ?? item.pago_por ?? null;
    const criado = item.criadoEm || item.criado_em || null;
    if (!id.trim() || id.length > 256) {
      throw new Error("O arquivo tem um lançamento sem ID válido. Use um backup exportado pelo Gestor.");
    }
    if (!["receita", "despesa"].includes(tipo) || !dataValida(data) || valor === null || valor <= 0
      || typeof descricao !== "string" || !descricao.trim()
      || typeof categoria !== "string" || !categoria.trim()
      || (criado !== null && (typeof criado !== "string" || !Number.isFinite(Date.parse(criado))))) {
      throw new Error("O arquivo tem um lançamento com data, valor, descrição ou categoria inválida.");
    }
    if (pagoPor && ![...PAGADORES, "Empresa"].includes(pagoPor)) {
      throw new Error("O arquivo tem uma despesa com pagador não reconhecido.");
    }
    const observacao = item.observacao ?? "";
    if (typeof observacao !== "string") throw new Error("Há uma observação inválida no arquivo.");
    return {
      id, tipo, data, valor: valor / 100, descricao, categoria,
      pago_por: tipo === "despesa" ? pagoPor || null : null, observacao: observacao || null, criado_em: criado
    };
  }

  /** Adapta os backups legados e valida o formato v3 antes do envio transacional. */
  function prepararBackup(arquivo) {
    const antigos = Array.isArray(arquivo);
    if (!antigos && (!arquivo || ![undefined, 1, 2, 3].includes(arquivo.versao))) {
      throw new Error("Versão de backup não reconhecida.");
    }
    const lancamentos = (antigos ? arquivo : arquivo.lancamentos);
    if (!Array.isArray(lancamentos)) throw new Error("O arquivo não é um backup do Gestor.");
    const linhas = lancamentos.map(normalizarLancamento);
    if (new Set(linhas.map(item => item.id)).size !== linhas.length) {
      throw new Error("O arquivo tem dois lançamentos com o mesmo ID.");
    }
    if (arquivo.versao !== 3) {
      return { lancamentos: linhas, movimentos: [], conciliacoes: {}, abertura: null };
    }
    const { movimentos, conciliacoes, abertura } = arquivo;
    if (!Array.isArray(movimentos) || !conciliacoes || typeof conciliacoes !== "object" || Array.isArray(conciliacoes)) {
      throw new Error("O arquivo não contém todas as seções da versão 3.");
    }
    if (abertura !== null && (!dataValida(abertura?.data) || centavos(abertura.valor) === null)) {
      throw new Error("O saldo inicial do arquivo é inválido.");
    }
    if (!Object.values(conciliacoes).every(situacao => SITUACOES.includes(situacao))) {
      throw new Error("Há uma conciliação inválida no arquivo.");
    }
    const ids = new Set();
    for (const item of movimentos) {
      if (!item || !UUID.test(item.id) || ids.has(item.id) || !["reembolso", "aporte"].includes(item.tipo)
        || !dataValida(item.data) || !(centavos(item.valor) > 0)
        || typeof item.criado_em !== "string" || !Number.isFinite(Date.parse(item.criado_em))
        || (item.cancelado_em != null && (typeof item.cancelado_em !== "string" || !Number.isFinite(Date.parse(item.cancelado_em))))
        || (item.substitui_id != null && !UUID.test(item.substitui_id))
        || (item.observacao != null && (typeof item.observacao !== "string" || item.observacao.length > 160))
        || (item.tipo === "reembolso" && (typeof item.despesa_id !== "string" || !PAGADORES.includes(item.beneficiario)))) {
        throw new Error("Há uma movimentação de caixa inválida no arquivo.");
      }
      ids.add(item.id);
    }
    return { lancamentos: linhas, movimentos, conciliacoes, abertura };
  }

  return { PAGADORES, TIPOS, afetaCaixa, calcular, centavos, dataValida, ePessoal, hoje, prepararBackup };
});
