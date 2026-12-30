/**
 * Auth por PIN → JWT.
 * Rate limit: 5 intentos fallidos por IP → bloqueo 5 min.
 */

const jwt = require("jsonwebtoken");
const { personaDelPase } = require("./_pase.js");

const JWT_SECRET = process.env.JWT_SECRET;
// TTL por rol. Maestros y saloneros pueden dejar la sesión abierta 1 año
// porque solo ven / editan lo suyo; para gerencia mantenemos 24h por seguridad
// (más datos sensibles). El TTL aplica a la firma del JWT; el frontend guarda
// el token en localStorage y lo reutiliza mientras esté vigente.
const TOKEN_TTL_ADMIN = "24h";
const TOKEN_TTL_LARGO = "365d";

// Lee PINs desde variables de entorno con prefijo PIN_
// Soporta tanto formato fijo (PIN_0001..0099) como aleatorio (PIN_290380)
function loadPins() {
  const pins = {};
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith("PIN_")) continue;
    const pinValue = key.substring(4); // quitar "PIN_"
    if (!/^\d{4,8}$/.test(pinValue)) continue;
    const [nombre, rol, recordId] = (process.env[key] || "").split("|");
    if (!nombre || !rol) continue;
    pins[pinValue] = {
      pin: pinValue,
      nombre,
      rol,
      recordId: recordId || null,
    };
  }
  return pins;
}

const PINS = loadPins();
console.log(`🔑 ${Object.keys(PINS).length} PINs cargados`);

// === Sesiones revocadas ===
// Un JWT no se puede "borrar": una vez firmado vive hasta que expira, y para
// maestros eso son 365 días. Cambiar el PIN NO lo mata — solo impide sacar uno
// nuevo. Así que para sacar a alguien antes de tiempo hace falta un corte:
// cualquier token de ese recordId firmado ANTES del corte deja de servir.
//
// Formato de la variable (varios cortes separados por coma):
//   REVOCAR_SESIONES="recIMWWnJGBnN8RMd:2026-09-29T18:00:00Z"
//
// El corte va junto con cambiar el PIN de esa persona. Sin el cambio de PIN,
// quien tenga el link viejo simplemente vuelve a entrar y saca token nuevo.
function loadRevocaciones() {
  const out = {};
  for (const par of (process.env.REVOCAR_SESIONES || "").split(",")) {
    const trozos = par.trim().split(":");
    const recordId = trozos.shift();
    if (!recordId || !trozos.length) continue;
    const corte = Date.parse(trozos.join(":")); // la fecha ISO trae ":" adentro
    if (Number.isNaN(corte)) {
      console.warn(`[AUTH] REVOCAR_SESIONES: fecha inválida para ${recordId}, se ignora`);
      continue;
    }
    out[recordId] = Math.floor(corte / 1000); // el `iat` del JWT va en segundos
  }
  return out;
}

const REVOCACIONES = loadRevocaciones();
for (const [rec, corte] of Object.entries(REVOCACIONES)) {
  console.log(`🚫 sesiones de ${rec} anteriores a ${new Date(corte * 1000).toISOString()} revocadas`);
}

// === Rate limit en memoria (suficiente para esta escala) ===
const attempts = new Map(); // ip → { count, blockedUntil }
const MAX_ATTEMPTS = 5;
const BLOCK_MS = 5 * 60 * 1000; // 5 min

function checkRateLimit(ip) {
  const entry = attempts.get(ip);
  if (!entry) return { ok: true };
  if (entry.blockedUntil && Date.now() < entry.blockedUntil) {
    return {
      ok: false,
      retryIn: Math.ceil((entry.blockedUntil - Date.now()) / 1000),
    };
  }
  if (entry.blockedUntil && Date.now() >= entry.blockedUntil) {
    attempts.delete(ip);
  }
  return { ok: true };
}

function recordFailure(ip) {
  const entry = attempts.get(ip) || { count: 0, blockedUntil: null };
  entry.count += 1;
  if (entry.count >= MAX_ATTEMPTS) {
    entry.blockedUntil = Date.now() + BLOCK_MS;
  }
  attempts.set(ip, entry);
}

function clearAttempts(ip) {
  attempts.delete(ip);
}

// === Login ===
function login(pin, ip) {
  const rl = checkRateLimit(ip);
  if (!rl.ok) {
    return {
      ok: false,
      error: `Demasiados intentos. Espera ${rl.retryIn}s.`,
    };
  }

  const user = PINS[pin];
  if (!user) {
    recordFailure(ip);
    return { ok: false, error: "PIN incorrecto" };
  }

  clearAttempts(ip);
  const rolesLargos = new Set(["maestro", "saloneros"]);
  const ttl = rolesLargos.has(user.rol) ? TOKEN_TTL_LARGO : TOKEN_TTL_ADMIN;
  const token = jwt.sign(
    { nombre: user.nombre, rol: user.rol, recordId: user.recordId },
    JWT_SECRET,
    { expiresIn: ttl }
  );

  console.log(
    `[AUTH] ${user.nombre} (${user.rol}) login OK desde ${ip} @ ${new Date().toISOString()}`
  );

  return {
    ok: true,
    token,
    user: { nombre: user.nombre, rol: user.rol },
  };
}

// === Entrada con el pase de la portada (una sola clave para todas las apps) ===
const USUARIO_DEL_PASE = {
  vicente: { nombre: "Vicente", rol: "gerencia" },
  mariela: { nombre: "Mariela", rol: "gerencia" },
  lili: { nombre: "Liliana", rol: "lili" },
  // Opera reservas; sin reportes de gerencia ni facturación de maestros.
  kati: { nombre: "Kati", rol: "saloneros" },
};
function loginConPase(cookie) {
  const user = USUARIO_DEL_PASE[personaDelPase(cookie)];
  if (!user) return { ok: false, error: "Entra por la portada" };
  const token = jwt.sign({ ...user, recordId: null }, JWT_SECRET, { expiresIn: TOKEN_TTL_ADMIN });
  return { ok: true, token, user };
}

// === Middleware de auth ===
function requireAuth(allowedRoles = null) {
  return (req, res, next) => {
    const auth = req.headers.authorization || "";
    const token = auth.replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Sin token" });

    try {
      const decoded = jwt.verify(token, JWT_SECRET);

      // Sesión cortada a mano: el token es válido pero ya no lo aceptamos.
      // 401 y no 403 a propósito — el front hace logout() y manda a la
      // portada, que es justo lo que queremos que le pase.
      const corte = REVOCACIONES[decoded.recordId];
      if (corte && (decoded.iat || 0) < corte) {
        return res.status(401).json({ error: "Tu sesión terminó. Volvé a entrar con tu link." });
      }

      if (allowedRoles && !allowedRoles.includes(decoded.rol)) {
        return res
          .status(403)
          .json({ error: "Sin permiso para esta acción" });
      }
      req.user = decoded;
      next();
    } catch (e) {
      return res.status(401).json({ error: "Token inválido o expirado" });
    }
  };
}

module.exports = { login, loginConPase, requireAuth, PINS };
