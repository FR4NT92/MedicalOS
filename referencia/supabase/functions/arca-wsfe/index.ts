import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import forge from "npm:node-forge@1.3.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const ENDPOINTS = {
  homologacion: {
    wsaa: "https://wsaahomo.afip.gov.ar/ws/services/LoginCms",
    wsfe: "https://wswhomo.afip.gov.ar/wsfev1/service.asmx",
  },
  produccion: {
    wsaa: "https://wsaa.afip.gov.ar/ws/services/LoginCms",
    wsfe: "https://servicios1.afip.gov.ar/wsfev1/service.asmx",
  },
} as const;

async function sbRest(path: string, opts: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

async function verifyUserAccess(req: Request, workspaceId: string) {
  const auth = req.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_KEY, Authorization: auth },
  });
  if (!userRes.ok) return null;
  const user = await userRes.json();
  const metaRole = user?.app_metadata?.role || user?.user_metadata?.role || "";
  const metaWs = user?.app_metadata?.workspace_id || user?.user_metadata?.workspace_id || "";
  if (metaRole === "SUPER_ADMIN") return user;
  if (metaWs && metaWs === workspaceId) return user;
  const dbRes = await sbRest(`users?id=eq.${encodeURIComponent(user.id)}&select=role,workspace_id`);
  const row = Array.isArray(dbRes.body) ? dbRes.body[0] : null;
  if (row && (row.role === "SUPER_ADMIN" || row.workspace_id === workspaceId)) return user;
  return null;
}

function xmlTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<(?:[a-zA-Z0-9_]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_]+:)?${tag}>`, "i"));
  return m ? m[1].trim() : "";
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function formatAfipIso(date: Date): string {
  // AFIP expects ISO-8601 with -03:00 offset
  const ar = new Date(date.getTime() - 3 * 3600 * 1000);
  return ar.toISOString().replace("Z", "-03:00").slice(0, 19) + "-03:00";
}

function formatAfipYmd(date: Date): string {
  const ar = new Date(date.getTime() - 3 * 3600 * 1000);
  return ar.toISOString().slice(0, 10).replace(/-/g, "");
}

function signLoginTicket(certPem: string, keyPem: string, service = "wsfe"): string {
  const now = new Date();
  const gen = new Date(now.getTime() - 5 * 60 * 1000);
  const exp = new Date(now.getTime() + 10 * 60 * 1000);
  const uniqueId = Math.floor(now.getTime() / 1000);

  const tra = `<?xml version="1.0" encoding="UTF-8"?>
<loginTicketRequest version="1.0">
  <header>
    <uniqueId>${uniqueId}</uniqueId>
    <generationTime>${formatAfipIso(gen)}</generationTime>
    <expirationTime>${formatAfipIso(exp)}</expirationTime>
  </header>
  <service>${service}</service>
</loginTicketRequest>`;

  const cert = forge.pki.certificateFromPem(certPem.trim());
  const privateKey = forge.pki.privateKeyFromPem(keyPem.trim());

  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(tra, "utf8");
  p7.addCertificate(cert);
  p7.addSigner({
    key: privateKey,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() },
    ],
  });
  p7.sign();
  const der = forge.asn1.toDer(p7.toAsn1()).getBytes();
  return forge.util.encode64(der);
}

async function getWsaaCredentials(
  workspaceId: string,
  cfg: any,
  ambiente: "homologacion" | "produccion"
): Promise<{ token: string; sign: string; expirationTime: string }> {
  const cache = cfg?.wsaaCache?.[ambiente];
  if (cache?.token && cache?.sign && cache?.expirationTime) {
    const expMs = new Date(cache.expirationTime).getTime();
    if (Number.isFinite(expMs) && expMs - Date.now() > 5 * 60 * 1000) {
      return { token: cache.token, sign: cache.sign, expirationTime: cache.expirationTime };
    }
  }

  const cms = signLoginTicket(cfg.certPem, cfg.keyPem, "wsfe");
  const soapEnvelope = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov">
  <soapenv:Header/>
  <soapenv:Body>
    <wsaa:loginCms>
      <wsaa:in0>${cms}</wsaa:in0>
    </wsaa:loginCms>
  </soapenv:Body>
</soapenv:Envelope>`;

  const res = await fetch(ENDPOINTS[ambiente].wsaa, {
    method: "POST",
    headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: '""' },
    body: soapEnvelope,
    signal: AbortSignal.timeout(15000),
  });
  const xml = await res.text();
  if (!res.ok || /faultstring/i.test(xml)) {
    const fault = xmlTag(xml, "faultstring") || `WSAA HTTP ${res.status}`;
    throw new Error(`ARCA WSAA: ${fault}`);
  }

  const innerXml = decodeHtmlEntities(xmlTag(xml, "loginCmsReturn"));
  const token = xmlTag(innerXml, "token");
  const sign = xmlTag(innerXml, "sign");
  const expirationTime = xmlTag(innerXml, "expirationTime");
  if (!token || !sign) {
    throw new Error("ARCA WSAA no devolvió Token/Sign válidos.");
  }

  // Persist WSAA ticket cache to avoid coe.alreadyAuthenticated on subsequent calls
  const nextCfg = {
    ...cfg,
    wsaaCache: {
      ...(cfg.wsaaCache || {}),
      [ambiente]: { token, sign, expirationTime },
    },
  };
  await sbRest(`integrations?id=eq.arca&workspace_id=eq.${encodeURIComponent(workspaceId)}`, {
    method: "PATCH",
    body: JSON.stringify({ config: nextCfg, updated_at: new Date().toISOString() }),
  }).catch(() => {});

  return { token, sign, expirationTime };
}

async function soapWsfe(ambiente: "homologacion" | "produccion", action: string, bodyXml: string): Promise<string> {
  const envelope = `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    ${bodyXml}
  </soap:Body>
</soap:Envelope>`;

  const res = await fetch(ENDPOINTS[ambiente].wsfe, {
    method: "POST",
    headers: {
      "Content-Type": "text/xml; charset=utf-8",
      SOAPAction: `"http://ar.gov.afip.dif.FEV1/${action}"`,
    },
    body: envelope,
    signal: AbortSignal.timeout(18000),
  });
  const xml = await res.text();
  if (!res.ok) {
    throw new Error(`ARCA WSFEv1 HTTP ${res.status}`);
  }
  return xml;
}

async function getLastAuthorized(
  ambiente: "homologacion" | "produccion",
  auth: { token: string; sign: string; cuit: string },
  ptoVta: number,
  cbteTipo: number
): Promise<number> {
  const xml = await soapWsfe(
    ambiente,
    "FECompUltimoAutorizado",
    `<FECompUltimoAutorizado xmlns="http://ar.gov.afip.dif.FEV1/">
      <Auth>
        <Token>${auth.token}</Token>
        <Sign>${auth.sign}</Sign>
        <Cuit>${auth.cuit}</Cuit>
      </Auth>
      <PtoVta>${ptoVta}</PtoVta>
      <CbteTipo>${cbteTipo}</CbteTipo>
    </FECompUltimoAutorizado>`
  );
  const errMsg = xmlTag(xml, "Msg");
  if (errMsg && !xmlTag(xml, "CbteNro")) {
    throw new Error(`ARCA FECompUltimoAutorizado: ${errMsg}`);
  }
  return Number(xmlTag(xml, "CbteNro") || 0);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({}));
    const { action, workspaceId } = body || {};
    if (!workspaceId) return json({ error: "Falta workspaceId." }, 400);

    const user = await verifyUserAccess(req, workspaceId);
    if (!user) return json({ error: "No autorizado para operar ARCA en esta clínica." }, 403);

    const integRes = await sbRest(
      `integrations?id=eq.arca&workspace_id=eq.${encodeURIComponent(workspaceId)}&select=*`
    );
    const integ = Array.isArray(integRes.body) ? integRes.body[0] : null;
    const cfg = body.configOverride || (typeof integ?.config === "string" ? JSON.parse(integ.config || "{}") : integ?.config || {});

    const cuit = String(cfg.cuit || "").replace(/\D/g, "");
    const ptoVta = Number(cfg.puntoVenta || 1);
    const ambiente: "homologacion" | "produccion" = cfg.ambiente === "produccion" ? "produccion" : "homologacion";

    if (!cuit || cuit.length !== 11) {
      return json({ error: "El CUIT emisor debe tener 11 dígitos válidos." }, 400);
    }
    if (!cfg.certPem || !cfg.keyPem) {
      return json(
        {
          error: "Falta cargar el Certificado Digital (.crt) y la Clave Privada (.key) de ARCA en Conexiones e Integraciones.",
          needsCertificates: true,
        },
        400
      );
    }

    if (action === "test") {
      const t0 = Date.now();
      const wsaa = await getWsaaCredentials(workspaceId, cfg, ambiente);
      const cbteTipo = cfg.condicionIva === "B" ? 6 : 11; // 11=Factura C, 6=Factura B
      const lastNro = await getLastAuthorized(ambiente, { ...wsaa, cuit }, ptoVta, cbteTipo);
      return json({
        ok: true,
        latencyMs: Date.now() - t0,
        ambiente,
        lastAuthorized: lastNro,
        cbteTipo,
        message: `ARCA ${ambiente === "produccion" ? "Producción" : "Homologación"} OK · Último comprobante PtoVta ${String(ptoVta).padStart(4, "0")}: #${lastNro}`,
      });
    }

    if (action === "emit") {
      const wsaa = await getWsaaCredentials(workspaceId, cfg, ambiente);
      const invoiceType = body.invoiceType === "A" ? "A" : body.invoiceType === "B" ? "B" : "C";
      const cbteTipo = invoiceType === "A" ? 1 : invoiceType === "B" ? 6 : 11;
      const lastNro = await getLastAuthorized(ambiente, { ...wsaa, cuit }, ptoVta, cbteTipo);
      const nextNro = lastNro + 1;

      const impTotal = Number(Number(body.amount || 0).toFixed(2));
      if (!Number.isFinite(impTotal) || impTotal <= 0) {
        return json({ error: "El importe debe ser mayor a 0." }, 400);
      }

      const rawDoc = String(body.docNumber || "").replace(/\D/g, "");
      let docTipo = 99; // Consumidor Final sin identificar
      let docNro = 0;
      if (rawDoc.length === 11) {
        docTipo = 80; // CUIT
        docNro = Number(rawDoc);
      } else if (rawDoc.length >= 6 && rawDoc.length <= 9) {
        docTipo = 96; // DNI
        docNro = Number(rawDoc);
      }

      const todayYmd = formatAfipYmd(new Date());
      const isFactC = cbteTipo === 11;
      const impNeto = isFactC ? impTotal : Number((impTotal / 1.21).toFixed(2));
      const impIva = isFactC ? 0 : Number((impTotal - impNeto).toFixed(2));
      const ivaXml = isFactC
        ? ""
        : `<Iva>
            <AlicIva>
              <Id>5</Id>
              <BaseImp>${impNeto.toFixed(2)}</BaseImp>
              <Importe>${impIva.toFixed(2)}</Importe>
            </AlicIva>
          </Iva>`;

      const soapBody = `<FECAESolicitar xmlns="http://ar.gov.afip.dif.FEV1/">
        <Auth>
          <Token>${wsaa.token}</Token>
          <Sign>${wsaa.sign}</Sign>
          <Cuit>${cuit}</Cuit>
        </Auth>
        <FeCAEReq>
          <FeCabReq>
            <CantReg>1</CantReg>
            <PtoVta>${ptoVta}</PtoVta>
            <CbteTipo>${cbteTipo}</CbteTipo>
          </FeCabReq>
          <FeDetReq>
            <FECAEDetRequest>
              <Concepto>2</Concepto>
              <DocTipo>${docTipo}</DocTipo>
              <DocNro>${docNro}</DocNro>
              <CbteDesde>${nextNro}</CbteDesde>
              <CbteHasta>${nextNro}</CbteHasta>
              <CbteFch>${todayYmd}</CbteFch>
              <ImpTotal>${impTotal.toFixed(2)}</ImpTotal>
              <ImpTotConc>0.00</ImpTotConc>
              <ImpNeto>${impNeto.toFixed(2)}</ImpNeto>
              <ImpOpEx>0.00</ImpOpEx>
              <ImpTrib>0.00</ImpTrib>
              <ImpIVA>${impIva.toFixed(2)}</ImpIVA>
              <FchServDesde>${todayYmd}</FchServDesde>
              <FchServHasta>${todayYmd}</FchServHasta>
              <FchVtoPago>${todayYmd}</FchVtoPago>
              <MonId>PES</MonId>
              <MonCotiz>1</MonCotiz>
              <CondicionIVAReceptorId>${invoiceType === "A" ? 1 : 5}</CondicionIVAReceptorId>
              ${ivaXml}
            </FECAEDetRequest>
          </FeDetReq>
        </FeCAEReq>
      </FECAESolicitar>`;

      const resXml = await soapWsfe(ambiente, "FECAESolicitar", soapBody);
      const resultado = xmlTag(resXml, "Resultado");
      const cae = xmlTag(resXml, "CAE");
      const caeVtoRaw = xmlTag(resXml, "CAEFchVto"); // YYYYMMDD
      const msg = xmlTag(resXml, "Msg");

      if (resultado !== "A" || !cae) {
        return json({ error: `ARCA rechazó el comprobante: ${msg || "Error de validación fiscal"}` }, 400);
      }

      const caeExpiration = caeVtoRaw.length === 8
        ? `${caeVtoRaw.slice(0, 4)}-${caeVtoRaw.slice(4, 6)}-${caeVtoRaw.slice(6, 8)}T23:59:59Z`
        : new Date(Date.now() + 10 * 86400000).toISOString();

      const fechaQr = `${todayYmd.slice(0, 4)}-${todayYmd.slice(4, 6)}-${todayYmd.slice(6, 8)}`;
      const qrPayload = {
        ver: 1,
        fecha: fechaQr,
        cuit: Number(cuit),
        ptoVta,
        tipoCmp: cbteTipo,
        nroCmp: nextNro,
        importe: impTotal,
        moneda: "PES",
        ctz: 1,
        tipoDocRec: docTipo,
        nroDocRec: docNro,
        tipoCodAut: "E",
        codAut: Number(cae),
      };
      const qrUrl = `https://www.afip.gob.ar/fe/qr/?p=${btoa(JSON.stringify(qrPayload))}`;
      const invoiceNumber = `${String(ptoVta).padStart(5, "0")}-${String(nextNro).padStart(8, "0")}`;

      return json({
        ok: true,
        cae,
        caeExpiration,
        invoiceNumber,
        cbteNro: nextNro,
        cbteTipo,
        invoiceType,
        docType: String(docTipo),
        docNumber: String(docNro || ""),
        qrUrl,
        ambiente,
      });
    }

    return json({ error: "Acción ARCA no reconocida." }, 400);
  } catch (err: any) {
    return json({ error: err?.message || "Error interno en arca-wsfe." }, 500);
  }
});
