// bot-loterias-estatistico.js — VERSÃO MELHORADA
// ============================================================
// Bot de automação para preenchimento de jogos na Mega-Sena
// Usa o gerador-estrategico.js para criar jogos inteligentes
// ============================================================

const { chromium } = require('playwright');
const fs           = require('fs');
const path         = require('path');
const readline     = require('readline');
const {
    gerarListaDeJogosEstrategicos,
    imprimirRankingScores,
    calcularFaixaSoma,
    assinaturaJogo,
    carregarHistoricoJogos,
    registrarJogoApostado,
} = require('./gerador-estrategico');

// ============================================================
// ⚙️  CARREGAMENTO DO .env (sem dependências externas)
// ============================================================

function carregarEnv() {
    const envPath = path.resolve(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;

    const linhas = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
    for (const linha of linhas) {
        const limpa = linha.trim();
        if (!limpa || limpa.startsWith('#')) continue;

        const sep = limpa.indexOf('=');
        if (sep === -1) continue;

        const chave = limpa.slice(0, sep).trim();
        let valor   = limpa.slice(sep + 1).trim();

        // Remove aspas simples/duplas nas extremidades, se houver
        if ((valor.startsWith('"') && valor.endsWith('"')) || (valor.startsWith("'") && valor.endsWith("'"))) {
            valor = valor.slice(1, -1);
        }

        if (chave && !(chave in process.env)) {
            process.env[chave] = valor;
        }
    }
}

carregarEnv();

// ============================================================
// ⚙️  CONFIGURAÇÕES
// ============================================================

// CPF: lido do arquivo .env ou da variável de ambiente CPF (veja .env.example)
const CPF       = (process.env.CPF || '').trim();
const STATE_DIR = path.resolve(__dirname, 'caixa_state');

// ── Configuração dos jogos ─────────────────────────────────
//
// modo: 'ponderado' → gera jogos por roleta ponderada (ideal para poucos jogos)
//       'wheeling'  → gera TODAS combinações dos top-10 números (máxima cobertura)
//
// ESTRATÉGIA RECOMENDADA (custo moderado):
//   1 jogo de 7 dezenas (ponderado)  — ~R$ 42
//   1 jogo de 6 dezenas (ponderado)  — ~R$ 6
//   1 jogo de 8 dezenas - ~R$ 168
//   1 jogo de 9 dezenas - ~R$ 504
//   1 jogo de 10 dezenas - ~R$ 1.260
//
// ESTRATÉGIA DE COBERTURA TOTAL (wheeling):
//   C(10,6) = 210 jogos a R$5 ≈ R$1.050
//   GARANTIA: se 6 dos seus top-10 saírem, você ACERTA A SENA.
//
const CONFIG_JOGOS = [
    { dezenas: 7, qtd: 54, modo: 'ponderado' }, // 54 jogos de 7 dezenas (54 × R$ 42 = R$ 2.268)
    { dezenas: 6, qtd: 5,  modo: 'ponderado' }, // 5 jogos de 6 dezenas  (5 × R$ 6  = R$ 30)
    // Total estimado: R$ 2.298,00
    // { dezenas: 6, qtd: 10, modo: 'wheeling' }, // descomente para wheeling
];

// Valor da aposta simples (6 dezenas) e limite máximo por carrinho (em R$)
const VALOR_APOSTA_SIMPLES = 6;
const LIMITE_CARRINHO      = 945;

// ============================================================
// UTILIDADES
// ============================================================

function perguntar(texto) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => rl.question(texto, resposta => {
        rl.close();
        resolve(resposta);
    }));
}

function cpfConfigurado(cpf) {
    return Boolean(cpf) && cpf !== '000.000.000-00';
}

function combinacao(n, k) {
    if (k > n) return 0;
    let res = 1;
    for (let i = 1; i <= k; i++) {
        res = (res * (n - i + 1)) / i;
    }
    return Math.round(res);
}

function calcularValorJogo(dezenas) {
    return combinacao(dezenas, 6) * VALOR_APOSTA_SIMPLES;
}

function formatarBRL(valor) {
    return valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function planejarCarrinhos(listaDeJogos, limite = LIMITE_CARRINHO) {
    const carrinhos = [];
    let atual = { jogos: 0, total: 0 };

    for (const jogo of listaDeJogos) {
        const valor = calcularValorJogo(jogo.length);
        if (atual.jogos > 0 && atual.total + valor > limite) {
            carrinhos.push(atual);
            atual = { jogos: 0, total: 0 };
        }
        atual.jogos++;
        atual.total += valor;
    }

    if (atual.jogos > 0) carrinhos.push(atual);
    return carrinhos;
}

function exibirResumoJogos(listaDeJogos) {
    const totalGeral = listaDeJogos.reduce((acc, j) => acc + calcularValorJogo(j.length), 0);
    const carrinhos  = planejarCarrinhos(listaDeJogos);

    console.log(`\n📋 RESUMO DOS JOGOS GERADOS:`);
    console.log(`   Total de jogos  : ${listaDeJogos.length}`);
    console.log(`   Valor total     : ${formatarBRL(totalGeral)}`);
    console.log(`   Limite/carrinho : ${formatarBRL(LIMITE_CARRINHO)} (${carrinhos.length} carrinho(s) previstos)`);
    carrinhos.forEach((c, idx) => {
        console.log(`     • Carrinho #${idx + 1}: ${c.jogos} jogo(s) — ${formatarBRL(c.total)}`);
    });
    console.log('');

    listaDeJogos.forEach((j, i) => {
        const soma  = j.reduce((a, b) => a + b, 0);
        const pares = j.filter(n => n % 2 === 0).length;
        const valor = calcularValorJogo(j.length);
        const { min, max } = calcularFaixaSoma(j.length);
        console.log(
            `   Jogo ${String(i + 1).padStart(2)} (${j.length} dez, ${formatarBRL(valor)}): [${j.join(', ')}]  soma=${soma} (ideal ${min}–${max})  par/ímpar=${pares}/${j.length - pares}`
        );
    });
    console.log('');
}

/**
 * Ajusta o volante para a quantidade desejada de dezenas.
 * Clica em #limpar-volante e, se necessário, ajusta via #aumentarnumero.
 */
async function ajustarVolante(page, alvoDezenas) {
    const btnLimpar = page.locator('#limpar-volante');
    if (await btnLimpar.isVisible()) {
        await btnLimpar.click();
        await page.waitForTimeout(300);
    }

    if (alvoDezenas > 6) {
        const extra = alvoDezenas - 6;
        for (let e = 0; e < extra; e++) {
            await page.locator('#aumentarnumero').click();
            await page.waitForTimeout(500);
        }
    }
}

// ============================================================
// BOT PRINCIPAL
// ============================================================

async function iniciarBot() {
    console.log('╔══════════════════════════════════════════════╗');
    console.log('║   🤖 BOT MEGA-SENA — Versão Estratégica       ║');
    console.log('╚══════════════════════════════════════════════╝\n');

    if (!cpfConfigurado(CPF)) {
        console.warn('⚠️  CPF não configurado no .env. Se o site pedir login, a execução será interrompida.\n');
    }

    // ── Exibe ranking antes de jogar ───────────────────────
    imprimirRankingScores(10);

    // ── Carrega histórico para evitar repetir jogos antigos ─
    const historicoJogos  = carregarHistoricoJogos();
    const jogosExistentes = new Set(
        historicoJogos
            .filter(item => Array.isArray(item.numeros))
            .map(item => assinaturaJogo(item.numeros))
    );
    const listaExistente = historicoJogos
        .filter(item => Array.isArray(item.numeros))
        .map(item => [...item.numeros]);

    if (jogosExistentes.size > 0) {
        console.log(`📚 Histórico carregado: ${jogosExistentes.size} jogo(s) anterior(es) serão evitados.`);
    }

    // ── Gera todos os jogos configurados (dedup global) ────
    console.log('🎲 Gerando jogos estratégicos...');
    const listaDeJogos = [];

    for (const config of CONFIG_JOGOS) {
        const jogos = gerarListaDeJogosEstrategicos(config.dezenas, config.qtd, config.modo, {
            jogosExistentes,
            listaExistente,
            tamanhoPool: config.tamanhoPool,
        });
        listaDeJogos.push(...jogos);
        console.log(`   ✅ ${jogos.length}x jogo(s) de ${config.dezenas} dezenas [${config.modo}] gerados.`);
    }

    if (listaDeJogos.length === 0) {
        console.error('❌ Nenhum jogo foi gerado. Verifique os arquivos de dados.');
        return;
    }

    // Ordena do menor para o maior número de dezenas (ex.: 6 antes de 7)
    // para evitar erro caso o volante do site não resete automaticamente de 7→6.
    listaDeJogos.sort((a, b) => a.length - b.length);

    exibirResumoJogos(listaDeJogos);

    // ── Abre o navegador ───────────────────────────────────
    console.log('🌐 Iniciando navegador...');
    const context = await chromium.launchPersistentContext(STATE_DIR, {
        headless: false,
        locale:   'pt-BR',
        viewport: { width: 1280, height: 900 },
    });

    const page = await context.newPage();

    try {
        console.log('🌐 Acessando Loterias Online...');
        await page.goto('https://www.loteriasonline.caixa.gov.br/', { waitUntil: 'commit' });

        // Aceita cookies / alertas
        await page.getByRole('button', { name: /aceitar/i }).click({ timeout: 3000 }).catch(() => {});
        await page.locator('#botaosim').click().catch(() => {});

        // ── Login (se necessário) ──────────────────────────
        const btnLogin = page.locator('#btnLogin');
        if (await btnLogin.isVisible()) {
            if (!cpfConfigurado(CPF)) {
                throw new Error('CPF não configurado! Preencha o arquivo .env (copie de .env.example) ou defina a variável CPF.');
            }
            await btnLogin.click();
            await page.waitForSelector('#username');
            await page.fill('#username', CPF);
            await page.click('#button-submit');
            await page.getByRole('button', { name: 'Receber código' }).click();
            console.log('📩 Aguardando login manual (verifique o e-mail/SMS)...');
        }

        // ── Navega até Mega da Virada ──────────────────────
        const linkMegaVirada = page.getByRole('link', { name: 'Mega da Virada' });
        await linkMegaVirada.waitFor({ state: 'visible', timeout: 0 });
        await linkMegaVirada.click();

        await page.waitForSelector('#n01', { timeout: 60000 });
        console.log(`\n📋 Iniciando preenchimento de ${listaDeJogos.length} jogo(s)...\n`);

        // ── Preenche os jogos no volante ───────────────────
        let valorCarrinho  = 0;
        let numeroCarrinho = 1;

        for (let i = 0; i < listaDeJogos.length; i++) {
            const jogo      = listaDeJogos[i];
            const valorJogo = calcularValorJogo(jogo.length);

            // Pausa automática ANTES de ultrapassar LIMITE_CARRINHO (R$)
            if (valorCarrinho > 0 && valorCarrinho + valorJogo > LIMITE_CARRINHO) {
                console.log(
                    `\n⚠️  PAUSA ANTES DO LIMITE (Carrinho #${numeroCarrinho}): acumulado ${formatarBRL(valorCarrinho)} ` +
                    `(próximo jogo de ${jogo.length} dez = ${formatarBRL(valorJogo)} → ultrapassaria ${formatarBRL(LIMITE_CARRINHO)}).`
                );
                console.log('   Finalize o pagamento deste carrinho (ou troque de dia/CPF, já que há limite diário de R$ 945,00 por CPF).');
                let confirmacao = '';
                while (confirmacao.trim().toLowerCase() !== 'ok') {
                    confirmacao = await perguntar("👉 Digite 'ok' após concluir o pagamento para continuar: ");
                }
                valorCarrinho = 0;
                numeroCarrinho++;
                console.log(`🚀 Iniciando Carrinho #${numeroCarrinho}...\n`);
            }

            if (valorJogo > LIMITE_CARRINHO) {
                console.warn(`⚠️  Atenção: este jogo (${formatarBRL(valorJogo)}) sozinho ultrapassa LIMITE_CARRINHO (${formatarBRL(LIMITE_CARRINHO)}).`);
            }

            const soma  = jogo.reduce((a, b) => a + b, 0);
            const pares = jogo.filter(n => n % 2 === 0).length;
            console.log(
                `🎰 Jogo ${i + 1}/${listaDeJogos.length} [C#${numeroCarrinho}] (${jogo.length} dez, ${formatarBRL(valorJogo)}) | ` +
                `soma=${soma} | p/i=${pares}/${jogo.length - pares} | [${jogo.join(', ')}]`
            );

            // Limpa o volante e ajusta a quantidade de dezenas
            await ajustarVolante(page, jogo.length);

            // Clica em cada número do jogo
            for (const num of jogo) {
                const numFormatado = num.toString().padStart(2, '0');
                await page.locator(`#n${numFormatado}`).click();
            }

            await page.waitForTimeout(1500);

            // Adiciona ao carrinho (regex tolera ícone/espaços no nome do botão)
            const btnCarrinho = page.getByRole('button', { name: /colocar no carrinho/i });
            if (!(await btnCarrinho.isEnabled())) {
                throw new Error(
                    `Botão "Colocar no Carrinho" desabilitado para o jogo ${i + 1} (${jogo.length} dezenas). ` +
                    'Verifique se o volante no site está configurado para a mesma quantidade de dezenas.'
                );
            }
            await btnCarrinho.click();
            valorCarrinho += valorJogo;
            registrarJogoApostado(jogo);
            console.log(
                `   ✅ Jogo ${i + 1} adicionado! Carrinho #${numeroCarrinho}: ${formatarBRL(valorCarrinho)} / ${formatarBRL(LIMITE_CARRINHO)}`
            );

            await page.waitForTimeout(1000);
        }

        const totalFinal = listaDeJogos.reduce((acc, j) => acc + calcularValorJogo(j.length), 0);
        console.log(`\n🏆 Todos os ${listaDeJogos.length} jogos foram adicionados! Total estimado: ${formatarBRL(totalFinal)}.`);
        console.log('   Confira o último carrinho e finalize o pagamento.');

    } catch (err) {
        console.error('❌ Erro durante a execução:', err.message);
    }
    // Nota: contexto mantido aberto intencionalmente para o usuário finalizar a compra
}

iniciarBot();
