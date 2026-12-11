// Ninguém recebe em duas folhas no mesmo mês: sobe o servidor com um banco vazio e testa pela API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const SERVIDOR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'folha-teste-'));
const porta = 40000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${porta}/api`;
let processo;

async function chamar(metodo, rota, corpo) {
  const r = await fetch(base + rota, {
    method: metodo,
    headers: { 'Content-Type': 'application/json' },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  const dados = r.status === 204 ? null : await r.json();
  return { status: r.status, dados };
}
const ok = async (...args) => {
  const r = await chamar(...args);
  assert.ok(r.status < 300, `${args[0]} ${args[1]} → ${r.status} ${JSON.stringify(r.dados)}`);
  return r.dados;
};

before(async () => {
  processo = spawn(process.execPath, [SERVIDOR], { env: { ...process.env, FOLHA_DADOS: pasta, PORT: String(porta) }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/info`)).ok) return;
    } catch { /* ainda subindo */ }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new Error('O servidor de teste não subiu.');
});

after(async () => {
  if (processo) {
    const saiu = new Promise((ok) => processo.once('exit', ok));
    processo.kill();
    await saiu;
  }
  fs.rmSync(pasta, { recursive: true, force: true });
});

let oficina;
let mes = 0;
const novoMes = () => ({ ano: 2030, mes: ++mes }); // cada teste usa um mês só dele

async function preparar() {
  if (!oficina) {
    [oficina] = await ok('GET', '/oficinas');
    await ok('POST', `/oficinas/${oficina.id}/folhas`, { apelido: 'VENDEDORES' });
  }
}
const funcionario = (nome, folha) => ok('POST', `/oficinas/${oficina.id}/funcionarios`, { nome, folha_numero: folha, salario: 2000 });
const mudarFolha = (f, folha) => ok('PUT', `/funcionarios/${f.id}`, { ...f, folha_numero: folha });
const abrir = (folha, m) => ok('POST', '/folhas-mensais', { oficina_id: oficina.id, folha_numero: folha, ...m });
const ler = (fm) => ok('GET', `/folhas-mensais/${fm.folha_mensal.id}`);
const nomes = (fm) => fm.lancamentos.map((l) => l.funcionario.nome);

test('trocou de folha com a folha antiga aberta: sai da antiga e entra só na nova', async () => {
  await preparar();
  const m = novoMes();
  const f = await funcionario('ANA', 1);
  const f1 = await abrir(1, m);
  assert.ok(nomes(f1).includes('ANA'));

  const salvo = await mudarFolha(f, 2);
  assert.equal(salvo.avisos.length, 1);
  assert.ok(!nomes(await ler(f1)).includes('ANA'));

  const f2 = await abrir(2, m);
  assert.ok(nomes(f2).includes('ANA'));
  assert.equal(f2.duplicados.length, 0);
});

test('trocou de folha com as duas abertas: o que foi lançado vai junto', async () => {
  await preparar();
  const m = novoMes();
  const f = await funcionario('BIA', 1);
  const f1 = await abrir(1, m);
  const f2 = await abrir(2, m);
  const l = f1.lancamentos.find((x) => x.funcionario.nome === 'BIA');
  await ok('PATCH', `/lancamentos/${l.id}`, { faltas: 2 });

  await mudarFolha(f, 2);
  assert.ok(!nomes(await ler(f1)).includes('BIA'));
  const depois = await ler(f2);
  assert.equal(depois.lancamentos.find((x) => x.funcionario.nome === 'BIA').faltas, 2);
});

test('já recebeu na folha antiga (fechada): não entra na nova no mesmo mês', async () => {
  await preparar();
  const m = novoMes();
  const f = await funcionario('CAU', 1);
  const f1 = await abrir(1, m);
  await ok('POST', `/folhas-mensais/${f1.folha_mensal.id}/fechar`);

  await mudarFolha(f, 2);
  const f2 = await abrir(2, m);
  assert.ok(!nomes(f2).includes('CAU'));
  assert.ok(!f2.pendentes.some((p) => p.nome === 'CAU'));
  assert.ok(f2.em_outra_folha.some((p) => p.nome === 'CAU'));

  // "Incluir na folha" não traz quem já recebeu; pedir pelo nome é recusado.
  assert.ok(!nomes(await ok('POST', `/folhas-mensais/${f2.folha_mensal.id}/incluir`)).includes('CAU'));
  const pedido = await chamar('POST', `/folhas-mensais/${f2.folha_mensal.id}/incluir`, { funcionario_ids: [f.id] });
  assert.equal(pedido.status, 409);

  // No mês seguinte vai pela folha nova.
  const prox = await abrir(2, novoMes());
  assert.ok(nomes(prox).includes('CAU'));
});

test('folha nova do mês já fechada sem ela: continua na antiga e não fica em duas', async () => {
  await preparar();
  const m = novoMes();
  const f = await funcionario('DUDA', 1);
  const f1 = await abrir(1, m);
  const f2 = await abrir(2, m);
  await ok('POST', `/folhas-mensais/${f2.folha_mensal.id}/fechar`);

  const salvo = await mudarFolha(f, 2);
  assert.match(salvo.avisos[0], /já está fechada/);
  assert.ok(nomes(await ler(f1)).includes('DUDA'));
  await ok('POST', `/folhas-mensais/${f1.folha_mensal.id}/fechar`);
});

test('quem já está em duas folhas (dados antigos) aparece no aviso e a folha não fecha', async () => {
  await preparar();
  const m = novoMes();
  const f = await funcionario('EVA', 1);
  const f1 = await abrir(1, m);
  const f2 = await abrir(2, m);
  // Simula o erro antigo: a mesma pessoa gravada nas duas folhas do mês.
  const banco = new DatabaseSync(path.join(pasta, 'folha.db'));
  banco.exec('PRAGMA busy_timeout = 5000');
  banco.prepare('INSERT INTO lancamentos (folha_mensal_id, funcionario_id) VALUES (?, ?)').run(f2.folha_mensal.id, f.id);
  banco.close();

  const d = await ler(f1);
  assert.deepEqual(d.duplicados.map((x) => x.nome), ['EVA']);
  const fechar = await chamar('POST', `/folhas-mensais/${f2.folha_mensal.id}/fechar`);
  assert.equal(fechar.status, 409);
  assert.match(fechar.dados.erro, /EVA/);

  // Tirando de uma das folhas, fecha normalmente.
  const l = (await ler(f2)).lancamentos.find((x) => x.funcionario.nome === 'EVA');
  await ok('DELETE', `/lancamentos/${l.id}`);
  await ok('POST', `/folhas-mensais/${f2.folha_mensal.id}/fechar`);
  await ok('POST', `/folhas-mensais/${f1.folha_mensal.id}/fechar`);
});
