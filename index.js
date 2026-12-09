import puppeteer from 'puppeteer';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';

// ---------------------------------------------------------------------------
// Configuração (variáveis de ambiente; .env é opcional)
// ---------------------------------------------------------------------------

if (fs.existsSync('.env')) {
  process.loadEnvFile('.env');
}

const CONFIG = {
  urlLogin: 'https://portal.unimedlestefluminense.coop.br/ServicosPortal/Login.aspx?url=/servicosportal/default.aspx',
  usuario: (process.env.UNIMED_USUARIO || '').trim(),
  senha: process.env.UNIMED_SENHA || '',
  vencimentoAlvo: (process.env.UNIMED_VENCIMENTO || '').trim(),
  headless: !['false', '0', 'no', 'nao', 'não'].includes((process.env.HEADLESS || 'true').trim().toLowerCase()),
  pastaDownloads: path.resolve(process.env.UNIMED_PASTA_DOWNLOADS || './downloads'),
  timeoutDownloadMs: 45000
};

const MENU = ['Serviços', 'Faturamento', 'Download de Documentos'];
const SELETOR_GRID_PRONTO = 'img[title="Faturas"], [id*="DXCBtn0"]';
const SELETOR_LOADING = [
  '.dxlpLoadingPanel',
  '.dxlpLoadingPanelWithContent',
  '.dxgvLoadingPanel',
  '.dxgvLoadingDiv',
  '.dxlpLoadingDiv',
  '[id$="_LP"]',
  '[id$="_LD"]',
  '[id*="LoadingPanel"]'
].join(', ');

const DOCUMENTOS = {
  FATURA: { indice: 0, termos: ['fatura'] },
  EXTRATO: { indice: 1, termos: ['extrato'] }
};

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toLocaleTimeString('pt-BR')}] ${msg}`);

function validarConfig() {
  const faltando = [];
  if (!CONFIG.usuario) faltando.push('UNIMED_USUARIO');
  if (!CONFIG.senha) faltando.push('UNIMED_SENHA');
  if (faltando.length) {
    throw new Error(`Variáveis de ambiente ausentes: ${faltando.join(', ')}. Copie .env.example para .env e preencha.`);
  }
  if (CONFIG.vencimentoAlvo && !/^\d{2}\/\d{2}\/\d{4}$/.test(CONFIG.vencimentoAlvo)) {
    throw new Error(`UNIMED_VENCIMENTO inválido ("${CONFIG.vencimentoAlvo}"). Use o formato DD/MM/AAAA.`);
  }
}

// ---------------------------------------------------------------------------
// DevExpress: loading panel
// ---------------------------------------------------------------------------

async function esperarDevExpressLivre(page, timeout = 30000) {
  await esperar(250); // dá tempo do LoadingPanel aparecer após um clique/callback
  await page.waitForFunction(
    (seletor) => !Array.from(document.querySelectorAll(seletor)).some((el) => {
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }),
    { timeout, polling: 200 },
    SELETOR_LOADING
  );
}

// ---------------------------------------------------------------------------
// DevExpress: menu (ASPxMenu)
// ---------------------------------------------------------------------------

/** Retorna o container clicável visível (.dxm-content / a / li) do item de menu com o texto exato. */
async function localizarItemMenu(page, texto, timeout) {
  const handle = await page.waitForFunction(
    (txt) => {
      const normalizar = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const visivel = (el) => {
        const s = window.getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const alvo = normalizar(txt);
      const candidatos = [
        ...document.querySelectorAll('span.dx-vam'),
        ...document.querySelectorAll('.dxm-content, a, li')
      ];
      const el = candidatos.find((c) => normalizar(c.textContent) === alvo && visivel(c));
      if (!el) return null;
      const container = el.closest('.dxm-content, a, li') || el;
      return visivel(container) ? container : el;
    },
    { timeout, polling: 200 },
    texto
  );
  return handle.asElement();
}

async function centroDoElemento(el) {
  await el.evaluate((e) => e.scrollIntoView({ block: 'center', inline: 'center' }));
  const box = await el.boundingBox();
  if (!box) throw new Error('Elemento sem área visível.');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function existeItemMenuVisivel(page, texto, timeout) {
  try {
    await localizarItemMenu(page, texto, timeout);
    return true;
  } catch {
    return false;
  }
}

async function navegarMenu(page, caminho) {
  for (let i = 0; i < caminho.length; i++) {
    const texto = caminho[i];
    const proximo = caminho[i + 1];
    log(`Menu: ${texto}`);

    const item = await localizarItemMenu(page, texto, 15000);
    const { x, y } = await centroDoElemento(item);
    await page.mouse.move(x, y, { steps: 8 });

    if (proximo) {
      // Hover costuma abrir o submenu; se não abrir, clica de verdade e espera de novo.
      if (!(await existeItemMenuVisivel(page, proximo, 1500))) {
        await page.mouse.click(x, y);
        if (!(await existeItemMenuVisivel(page, proximo, 5000))) {
          throw new Error(`Submenu "${proximo}" não abriu após hover/clique em "${texto}".`);
        }
      }
    } else {
      await esperar(200);
      await page.mouse.click(x, y);
    }
  }
}

async function abrirDownloadDeDocumentos(page) {
  if (await page.$(SELETOR_GRID_PRONTO)) return;
  log(`Navegando: ${MENU.join(' > ')}`);
  await navegarMenu(page, MENU);
  await page.waitForSelector(SELETOR_GRID_PRONTO, { visible: true, timeout: 45000 });
  await esperarDevExpressLivre(page);
}

// ---------------------------------------------------------------------------
// Captura de downloads (CDP + PDFs abertos inline em nova aba/iframe/blob)
// ---------------------------------------------------------------------------

class CapturaDownloads {
  constructor(browser, pasta) {
    this.browser = browser;
    this.pasta = pasta;
    this.eventos = [];
    this.ouvintes = new Set();
    this.paginasMonitoradas = new WeakSet();
    this.downloads = new Map();
  }

  async iniciar() {
    const cdp = await this.browser.target().createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: this.pasta,
      eventsEnabled: true
    });
    cdp.on('Browser.downloadWillBegin', (e) => {
      this.downloads.set(e.guid, { nome: e.suggestedFilename, url: e.url });
    });
    cdp.on('Browser.downloadProgress', (e) => {
      if (e.state !== 'completed') return;
      const info = this.downloads.get(e.guid) || {};
      this.emitir({ origem: 'download', arquivo: path.join(this.pasta, e.guid), nome: info.nome, url: info.url });
    });

    for (const p of await this.browser.pages()) this.monitorarPagina(p);
    this.browser.on('targetcreated', async (t) => {
      if (t.type() !== 'page') return;
      const p = await t.page().catch(() => null);
      if (p) this.monitorarPagina(p);
    });
  }

  monitorarPagina(page) {
    if (this.paginasMonitoradas.has(page)) return;
    this.paginasMonitoradas.add(page);
    page.on('response', async (resp) => {
      const h = resp.headers();
      const tipo = (h['content-type'] || '').toLowerCase();
      const disposicao = (h['content-disposition'] || '').toLowerCase();
      const pareceArquivo = tipo.includes('pdf') || /\.pdf\b/.test(disposicao) || /\.pdf(\?|$)/i.test(resp.url());
      // Anexos (Content-Disposition: attachment) chegam pelo evento de download do CDP.
      if (!pareceArquivo || disposicao.startsWith('attachment') || resp.status() !== 200) return;
      const buffer = await resp.buffer().catch(() => null);
      if (!buffer || buffer.subarray(0, 4).toString() !== '%PDF') return;
      this.emitir({ origem: 'inline', buffer, url: resp.url() });
    });
  }

  emitir(evento) {
    evento.em = Date.now();
    this.eventos.push(evento);
    for (const fn of this.ouvintes) fn();
  }

  /** Aguarda o primeiro arquivo capturado após `desde` e salva como `nomeBase.pdf`. */
  aguardarArquivo(desde, nomeBase, timeoutMs) {
    return new Promise((resolve) => {
      const finalizar = (resultado) => {
        clearTimeout(timer);
        this.ouvintes.delete(verificar);
        resolve(resultado);
      };
      const verificar = () => {
        const evento = this.eventos.find((e) => e.em >= desde && !e.consumido);
        if (!evento) return;
        evento.consumido = true;
        const ext = path.extname(evento.nome || '') || '.pdf';
        const destino = path.join(this.pasta, `${nomeBase}${ext}`);
        if (evento.origem === 'download') {
          fs.renameSync(evento.arquivo, destino);
        } else {
          fs.writeFileSync(destino, evento.buffer);
        }
        finalizar({ destino, origem: evento.origem });
      };
      const timer = setTimeout(() => finalizar(null), timeoutMs);
      this.ouvintes.add(verificar);
      verificar();
    });
  }

  /** Descarta capturas duplicadas que cheguem logo após uma captura válida. */
  async descartarPendentes(graceMs = 2000) {
    await esperar(graceMs);
    for (const e of this.eventos) {
      if (e.consumido) continue;
      e.consumido = true;
      if (e.origem === 'download') fs.rmSync(e.arquivo, { force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Grid de documentos
// ---------------------------------------------------------------------------

/**
 * Localiza o botão (Fatura/Extrato) na linha do vencimento alvo, ou na 1ª linha com "Pago" desmarcado.
 * Os ids DXCBtnN são sequenciais no grid inteiro (linha 2 = DXCBtn2/DXCBtn3), por isso o botão é
 * identificado pelo title/alt da imagem, com o índice na linha como fallback.
 */
async function localizarBotaoDocumento(page, vencimento, tipo) {
  const { indice, termos } = DOCUMENTOS[tipo];
  const resultado = await page.evaluateHandle((venc, indiceBotao, termosBotao) => {
    const SELETOR_BOTAO = '[id*="DXCBtn"], img[title="Faturas"]';
    const visivel = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
    };

    let linhas = Array.from(document.querySelectorAll('tr[id*="DXDataRow"]'));
    if (!linhas.length) {
      // fallback: <tr> mais interno que contém botões (ignora tabelas de layout)
      linhas = Array.from(document.querySelectorAll('tr')).filter((tr) => tr.querySelector(SELETOR_BOTAO) &&
        !Array.from(tr.querySelectorAll('tr')).some((sub) => sub.querySelector(SELETOR_BOTAO)));
    }

    const cabecalhos = Array.from(document.querySelectorAll('.dxgvHeader')).map((h) => h.textContent.trim().toLowerCase());
    const colVenc = cabecalhos.indexOf('vencimento');
    const vencimentoDa = (tr) => {
      const celula = colVenc >= 0 ? tr.children[colVenc] : null;
      const texto = celula ? celula.textContent : tr.textContent;
      return (texto.match(/\d{2}\/\d{2}\/\d{4}/) || [''])[0];
    };
    const emAberto = (tr) => {
      const chk = tr.querySelector('input[type="checkbox"], [class*="CheckBox"]');
      if (chk) return chk.matches('input') ? !chk.checked : /unchecked/i.test(chk.className);
      return /\b(em aberto|pendente|a vencer)\b/i.test(tr.textContent);
    };

    const linha = venc ? linhas.find((tr) => vencimentoDa(tr) === venc) : linhas.find(emAberto);
    if (!linha) {
      return { erro: true, vencimentos: linhas.map(vencimentoDa) };
    }

    const vistos = new Set();
    const botoes = Array.from(linha.querySelectorAll('[id*="DXCBtn"], img[title], img[alt]'))
      .map((el) => el.closest('a, [id*="DXCBtn"], [onclick]') || el)
      .filter((el) => (vistos.has(el) ? false : (vistos.add(el), visivel(el))));
    const textoBotao = (el) => [el.title, el.getAttribute('alt'), el.textContent,
      ...Array.from(el.querySelectorAll('img')).flatMap((i) => [i.title, i.alt])].join(' ').toLowerCase();
    const botao = botoes.find((b) => termosBotao.some((t) => textoBotao(b).includes(t))) || botoes[indiceBotao];
    if (botao) botao.dataset.botVencimento = vencimentoDa(linha);
    return botao || null;
  }, vencimento, indice, termos);

  const el = resultado.asElement();
  if (el) {
    const vencimentoLinha = await el.evaluate((b) => b.dataset.botVencimento);
    return { botao: el, vencimentoLinha };
  }

  const info = await resultado.jsonValue();
  await resultado.dispose();
  if (info?.erro) {
    const alvo = vencimento ? `com vencimento ${vencimento}` : 'em aberto (coluna "Pago" desmarcada)';
    throw new Error(`Nenhuma linha ${alvo} encontrada no grid. Vencimentos disponíveis: ${info.vencimentos.join(' | ') || '(nenhum)'}`);
  }
  throw new Error(`Botão "${tipo}" não encontrado na linha alvo.`);
}

/** Extrai os arquivos de um .zip (sem dependências) e devolve os nomes gravados. */
function extrairZip(arquivoZip, pastaDestino, nomeBase) {
  const zip = fs.readFileSync(arquivoZip);
  const fimDiretorio = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (fimDiretorio < 0) throw new Error(`ZIP inválido: ${arquivoZip}`);
  const total = zip.readUInt16LE(fimDiretorio + 10);
  let pos = zip.readUInt32LE(fimDiretorio + 16);

  const gravados = [];
  for (let i = 0; i < total; i++) {
    const metodo = zip.readUInt16LE(pos + 10);
    const tamanho = zip.readUInt32LE(pos + 20);
    const lenNome = zip.readUInt16LE(pos + 28);
    const lenExtra = zip.readUInt16LE(pos + 30);
    const lenComent = zip.readUInt16LE(pos + 32);
    const offsetLocal = zip.readUInt32LE(pos + 42);
    const nomeOriginal = zip.toString('utf8', pos + 46, pos + 46 + lenNome);
    pos += 46 + lenNome + lenExtra + lenComent;
    if (nomeOriginal.endsWith('/')) continue;

    const inicioDados = offsetLocal + 30 + zip.readUInt16LE(offsetLocal + 26) + zip.readUInt16LE(offsetLocal + 28);
    const dados = zip.subarray(inicioDados, inicioDados + tamanho);
    let conteudo;
    if (metodo === 0) conteudo = dados;
    else if (metodo === 8) conteudo = zlib.inflateRawSync(dados);
    else throw new Error(`Compressão ZIP não suportada (método ${metodo}) em ${nomeOriginal}`);

    const ext = path.extname(nomeOriginal).toLowerCase();
    const repetidos = gravados.filter((g) => path.extname(g) === ext).length;
    const nome = `${nomeBase}${repetidos ? `_${repetidos + 1}` : ''}${ext}`;
    fs.writeFileSync(path.join(pastaDestino, nome), conteudo);
    gravados.push(nome);
  }
  return gravados;
}

async function fecharAbasExtras(browser, paginaPrincipal) {
  for (const p of await browser.pages()) {
    if (p !== paginaPrincipal && !p.isClosed()) await p.close().catch(() => {});
  }
  await paginaPrincipal.bringToFront();
}

/** Recarrega a tela de documentos via GET (nunca reenvia o POST do postback). */
async function recarregarDocumentos(browser, page, urlDocumentos) {
  await fecharAbasExtras(browser, page);
  await page.goto(urlDocumentos, { waitUntil: 'networkidle2', timeout: 60000 });
  await abrirDownloadDeDocumentos(page);
}

/**
 * Baixa um documento do grid. O botão dispara um callback que redireciona o frame principal
 * para DownloadDocumento.aspx (attachment .zip). Depois desse redirecionamento o cliente DevExpress
 * passa a ignorar novos callbacks, por isso a tela é recarregada antes de cada documento seguinte.
 * Retorna o vencimento da linha usada e os arquivos gravados.
 */
async function baixarDocumento({ browser, page, captura, urlDocumentos, vencimento, tipo, recarregarAntes }) {
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    if (recarregarAntes || tentativa > 1) {
      if (tentativa > 1) log(`${tipo}: nenhum arquivo recebido; tentando de novo.`);
      await recarregarDocumentos(browser, page, urlDocumentos);
    }

    await esperarDevExpressLivre(page);
    const { botao, vencimentoLinha } = await localizarBotaoDocumento(page, vencimento, tipo);
    const nomeBase = `${tipo}_${(vencimentoLinha || vencimento || 'sem-data').replace(/\//g, '-')}`;
    const desde = Date.now();
    log(`${tipo}: clicando na linha com vencimento ${vencimentoLinha} (tentativa ${tentativa})...`);
    await botao.click({ delay: 60 });
    await botao.dispose();

    const resultado = await captura.aguardarArquivo(desde, nomeBase, CONFIG.timeoutDownloadMs);
    await esperarDevExpressLivre(page).catch(() => {});
    if (!resultado) continue;

    await captura.descartarPendentes();
    await fecharAbasExtras(browser, page);

    let arquivos = [path.basename(resultado.destino)];
    if (resultado.destino.toLowerCase().endsWith('.zip')) {
      arquivos = extrairZip(resultado.destino, CONFIG.pastaDownloads, nomeBase);
      fs.rmSync(resultado.destino);
    }
    if (!arquivos.some((a) => a.toLowerCase().endsWith('.pdf'))) {
      throw new Error(`${tipo}: arquivo baixado não contém PDF (${arquivos.join(', ')}).`);
    }
    log(`${tipo}: ${arquivos.join(', ')} (${resultado.origem})`);
    return { vencimento: vencimentoLinha, arquivos };
  }
  throw new Error(`${tipo}: download não concluído após 2 tentativas.`);
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

async function primeiroVisivel(page, seletor) {
  for (const el of await page.$$(seletor)) {
    if (await el.isVisible()) return el;
  }
  return null;
}

async function login(page) {
  log('Acessando o portal...');
  await page.goto(CONFIG.urlLogin, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForSelector('input[type="password"]', { visible: true, timeout: 30000 });

  const campoUsuario = await primeiroVisivel(page, 'input[type="text"]:not([readonly])');
  const campoSenha = await primeiroVisivel(page, 'input[type="password"]');
  if (!campoUsuario || !campoSenha) throw new Error('Campos de usuário/senha visíveis não encontrados.');

  await campoUsuario.click({ count: 3 });
  await campoUsuario.type(CONFIG.usuario, { delay: 50 });
  await campoSenha.click({ count: 3 });
  await campoSenha.type(CONFIG.senha, { delay: 50 });

  const botaoEntrar = await page.$('#pgcLogin_btnEntrarPJ_CD') || await page.$('input[name="pgcLogin$btnEntrarPJ"]');
  log('Entrando...');
  if (botaoEntrar) await botaoEntrar.click();
  else await page.keyboard.press('Enter');

  await page.waitForFunction(
    () => !document.querySelector('input[type="password"]') ||
      /servi[cç]os|papel zero/i.test(document.body.innerText) && !/login\.aspx/i.test(location.href),
    { timeout: 45000, polling: 500 }
  );
  if (/login\.aspx/i.test(page.url())) {
    throw new Error('Login não concluído (ainda na página de login). Verifique usuário/senha.');
  }
  await esperarDevExpressLivre(page);
  log('Login OK.');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  validarConfig();
  fs.mkdirSync(CONFIG.pastaDownloads, { recursive: true });

  const browser = await puppeteer.launch({
    headless: CONFIG.headless,
    defaultViewport: CONFIG.headless ? { width: 1600, height: 1000 } : null,
    args: ['--start-maximized', '--no-sandbox', '--disable-setuid-sandbox', '--window-size=1600,1000'],
    ignoreDefaultArgs: ['--enable-automation']
  });

  try {
    const captura = new CapturaDownloads(browser, CONFIG.pastaDownloads);
    await captura.iniciar();

    const [page] = await browser.pages();
    captura.monitorarPagina(page);
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
    });

    await login(page);
    await abrirDownloadDeDocumentos(page);
    const urlDocumentos = page.url();

    log(`Alvo: ${CONFIG.vencimentoAlvo ? `vencimento ${CONFIG.vencimentoAlvo}` : 'primeira fatura em aberto'}`);
    const comum = { browser, page, captura, urlDocumentos };
    const fatura = await baixarDocumento({ ...comum, tipo: 'FATURA', vencimento: CONFIG.vencimentoAlvo });
    // O Extrato usa o vencimento da linha da Fatura, garantindo que os dois são do mesmo mês.
    const extrato = await baixarDocumento({ ...comum, tipo: 'EXTRATO', vencimento: fatura.vencimento, recarregarAntes: true });

    const arquivos = [...fatura.arquivos, ...extrato.arquivos].map((a) => path.join(CONFIG.pastaDownloads, a));
    log(`Concluído. Arquivos:\n  ${arquivos.join('\n  ')}`);
  } finally {
    await browser.close();
  }
}

main().catch((erro) => {
  console.error(`Erro na automação Unimed: ${erro.message}`);
  process.exitCode = 1;
});
