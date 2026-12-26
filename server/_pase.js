/* El pase: dice quién es la persona, va firmado y vence solo.
 * Lo firma la portada y lo leen las apps. Esta es la copia maestra: cada app
 * lleva una copia idéntica de este archivo y el mismo PASE_SECRETO. */
const crypto = require("node:crypto");

const firmar = (texto, secreto) => crypto.createHmac("sha256", secreto).update(texto).digest("base64url");

function iguales(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function secretoValido(secreto) {
  if (!secreto || secreto.length < 32) throw new Error("PASE_SECRETO falta o es muy corto");
  return secreto;
}

/** tipo: "pase" abre las apps; "aparato" solo dice que ese teléfono ya se confirmó. */
function crear(tipo, persona, dias, secreto, ahora = Date.now()) {
  const cuerpo = Buffer.from(JSON.stringify({ tipo, persona, vence: ahora + dias * 86400000 })).toString("base64url");
  return `${cuerpo}.${firmar(cuerpo, secretoValido(secreto))}`;
}

/** Devuelve la persona, o null si el pase es falso, vencido o de otro tipo. */
function leer(tipo, valor, secreto, ahora = Date.now()) {
  if (!secreto || secreto.length < 32) return null;
  const [cuerpo, firma, sobra] = String(valor || "").split(".");
  if (!cuerpo || !firma || sobra !== undefined || !iguales(firma, firmar(cuerpo, secreto))) return null;
  try {
    const d = JSON.parse(Buffer.from(cuerpo, "base64url").toString("utf8"));
    return d.tipo === tipo && d.vence > ahora ? d.persona : null;
  } catch { return null; }
}

function galleta(cabecera, nombre) {
  for (const par of String(cabecera || "").split(";")) {
    const i = par.indexOf("=");
    if (i > -1 && par.slice(0, i).trim() === nombre) return par.slice(i + 1).trim();
  }
  return "";
}

/** Quién trae el pase, a partir de la cabecera Cookie. */
const personaDelPase = (cookie) => leer("pase", galleta(cookie, "gc_pase"), process.env.PASE_SECRETO);

module.exports = { crear, leer, iguales, galleta, personaDelPase };
