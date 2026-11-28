import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/hooks/use-toast'
import { useApp } from '@/context/app-context'
import { useAuth } from '@/context/auth-context'
import {
  compraDistribuicaoService,
  compraConfigService,
  fornecedoresProdutoService,
  PERCENTUAL_MAXIMO_PADRAO,
} from '@/services/compraDistribuicao'
import type { CompraDistribuicaoRecord, FornecedorProdutoRecord } from '@/lib/types'
import { DEFAULT_MINIMO_DE_COMPRA } from '@/lib/types'
import { cn } from '@/lib/utils'

/**
 * Cartão "Comprar" da Consolidação para Compras: distribui a quantidade total
 * do produto entre os fornecedores da LISTA DO PRODUTO (vínculo persistente da
 * coleção fornecedores_produto — incluídos via dropdown e removidos pela
 * lixeira). O percentual máximo (padrão 125%) é editável e persistido por
 * ciclo+produto (coleção compra_config). "Distribuir igualmente" divide o
 * MÁXIMO entre os selecionados em percentuais INTEIROS (o último recebe a
 * sobra, a soma fecha exatamente no máximo); quantidades são arredondadas para
 * KG INTEIROS. "Total Comprado" é a SOMA dos kg das linhas (não o máximo
 * aplicado ao pedido) e "% Comprado" = Total Comprado ÷ Total Pedido × 100,
 * ambos em tempo real. Percentuais acima do máximo NÃO travam o cartão: a soma maior
 * que o máximo mostra aviso e o cartão permite salvar (o % Comprado fica
 * amarelo). A compra JÁ GRAVADA abre carregada (fornecedores marcados,
 * percentuais e kg atuais) e SALVA POR CIMA das linhas existentes
 * (coleção compra_distribuicao, atualização em vez de duplicação), com botão
 * "Cancelar" que descarta as alterações da sessão e recarrega do banco.
 * Quando a distribuição já está gravada (produto "Comprado"), o cartão abre
 * em MODO EDIÇÃO: título "Editar compra", badge "Editando distribuição
 * gravada" no topo e botão "Salvar alterações" — o caminho visível para
 * reabrir e alterar percentuais/fornecedores de uma compra já feita.
 * Percentual e QUANTIDADE são duas visões da mesma distribuição (0.0.317,
 * redesenho a pedido do usuário): o cartão abre em modo percentual; ao
 * escolher "Por quantidade", os percentuais já definidos são PRESERVADOS e o
 * campo de kg de cada fornecedor selecionado fica aberto para edição — e as
 * duas colunas acompanham uma à outra em tempo real (editar kg → percentual
 * da linha = qtd ÷ Total Pedido × 100; editar percentual → kg derivado).
 * "Distribuir igualmente" é uma AÇÃO, não um modo: funciona com qualquer modo
 * selecionado e atualiza percentuais (inteiros, máximo ÷ selecionados, sobra
 * no último — 0.0.311) e quantidades juntas. A quantidade digitada é a fonte
 * da verdade gravada e o percentual correspondente é derivado e persistido
 * junto (nunca re-inventado — 0.0.315). Acima do máximo: aviso, não trava.
 * PARCELAS no módulo do mínimo de compra (0.0.321, verbatim do usuário: "As
 * parcelas compradas dos fornecedores também devem ser arredondadas para os
 * módulos de compra"): todo kg por fornecedor é arredondado PARA CIMA ao
 * múltiplo do mínimo de compra do produto (com mínimo 20, uma parcela de 327
 * vira 340; 12 vira 20; 0 fica 0) — nos três caminhos que geram kg (edição de
 * percentual, edição de kg e Distribuir igualmente). A soma das parcelas pode
 * exceder a base arredondada (cada parcela sobe): aceitável, o aviso amarelo
 * existente cobre e o salvar não trava. Mínimo 1 (default) mantém a parcela
 * inteira simples de antes. Quando alguma parcela é efetivamente elevada ao
 * módulo (mínimo > 1), o cartão mostra a nota "(parcelas arredondadas ao
 * múltiplo de N)" junto ao Total Comprado.
 */
const NOTA_PARCELA_ARREDONDADA = 'arredondadas ao múltiplo de'

type ModoDistribuicao = 'igual' | 'percentual' | 'quantidade'

interface CartaoComprarDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  produtoId: string
  produtoNome: string
  unidade: string
  quantidadeTotal: number
  /** Mínimo de compra por produto (cadastro /produtos, default 1). A quantidade
      base do cartão é arredondada PARA CIMA ao múltiplo deste mínimo (0.0.319). */
  minimoDeCompra?: number
  cicloId: string
  dataEntrega: string
  chamadaId: string
  onDistribuicaoGravada: () => void
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return ''
  return String(Math.round(value * 100) / 100).replace('.', ',')
}

function parsePercent(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s/g, '').replace('%', '').replace(',', '.')
  if (!cleaned) return null
  const v = Number(cleaned)
  if (!Number.isFinite(v)) return null
  return Math.round(v * 100) / 100
}

/** Quantidades em KG INTEIROS (pt-BR, sem casas decimais). */
function formatQty(value: number): string {
  return (value || 0).toLocaleString('pt-BR', { maximumFractionDigits: 0 })
}

/**
 * Divide `total` em `n` parcelas INTEIRAS que somam exatamente `total`
 * (distribuição do resto uma a uma, das últimas para as primeiras).
 * Ex.: 125 em 3 → 42/42/41 (a ordem de exibição é por fornecedor).
 */
function dividirInteiro(total: number, n: number): number[] {
  if (n <= 0) return []
  const base = Math.floor(total / n)
  const resto = total - base * n
  return Array.from({ length: n }, (_, i) => base + (i < resto ? 1 : 0))
}

/**
 * Deriva o percentual do kg digitado (qtd ÷ total pedido × 100, 2 casas) —
 * regra da 0.0.315: o percentual nunca é re-inventado, é derivado da
 * quantidade gravada. No cartão (0.0.317) é TAMBÉM a atualização em tempo
 * real do campo de percentual quando o kg é editado.
 */
function derivarPercentualDaQuantidade(qtd: number, quantidadeTotal: number): number {
  if (qtd <= 0 || quantidadeTotal <= 0) return 0
  return Math.round((qtd / quantidadeTotal) * 10000) / 100
}

/**
 * ARREDONDAMENTO DE PARCELA (0.0.321): há alguma parcela de fornecedor que foi
 * ELEVADA pela regra do módulo do mínimo de compra? (parcela > kg inteiro
 * simples derivado do percentual) — controla a nota exibida no topo do cartão.
 * Mínimo ≤ 1 nunca eleva: sem nota.
 */
const temParcelaArredondada = (
  percentuaisList: Record<string, string>,
  selecionadosSet: Set<string>,
  base: number,
  minimo: number,
): boolean => {
  for (const id of selecionadosSet) {
    const kgSimples = calcularQuantidadeKg(percentuaisList[id], base)
    if (kgSimples > 0 && kgSimples !== arredondarParcelaAteMultiploMinimo(kgSimples, minimo)) {
      return true
    }
  }
  return false
}

/**
 * Quantidade a COMPRAR (0.0.319): o total pedido é arredondado PARA CIMA ao
 * próximo múltiplo do mínimo de compra do produto (ex.: 975 kg com mínimo 20
 * → 980; já múltiplo exato fica como está). Mínimo ≤ 1 (default) não altera
 * nada — arredonda para o inteiro, como antes.
 */
function arredondarAteMultiploMinimo(quantidadeTotal: number, minimoDeCompra: number): number {
  if (!Number.isFinite(quantidadeTotal) || quantidadeTotal <= 0) return 0
  const minimo = Number(minimoDeCompra)
  if (!Number.isFinite(minimo) || minimo <= 1) return Math.round(quantidadeTotal)
  return Math.ceil(quantidadeTotal / minimo) * minimo
}

/** KG INTEIROS: arredonda para o inteiro mais próximo (mesma conta das linhas). */
function calcularQuantidadeKg(percentualStr: string | undefined, quantidadeTotal: number): number {
  const p = parsePercent(percentualStr || '')
  if (p === null || p <= 0 || quantidadeTotal <= 0) return 0
  return Math.round((p / 100) * quantidadeTotal)
}

/**
 * PARCELAS no módulo do mínimo de compra (0.0.321): arredonda a parcela
 * calculada PARA CIMA ao próximo múltiplo do mínimo de compra do produto
 * (com mínimo 20, 326,67 → 340; 12 → 20; 0 fica 0). Mínimo ≤ 1 (default) não
 * altera nada — devolve a parcela inteira simples. A soma das parcelas pode
 * subir acima da base: aceitável (aviso amarelo, não trava).
 */
function arredondarParcelaAteMultiploMinimo(parcela: number, minimoDeCompra: number): number {
  if (!Number.isFinite(parcela) || parcela <= 0) return 0
  const minimo = Number(minimoDeCompra)
  if (!Number.isFinite(minimo) || minimo <= 1) return Math.round(parcela)
  return Math.ceil(parcela / minimo) * minimo
}

/**
 * KG digitado no modo "Por quantidade": texto pt-BR do campo → kg inteiro
 * (vazio/inválido/negativo = 0; valor decimal é arredondado para o inteiro
 * mais próximo, mesmo padrão de kg inteiros dos outros modos).
 */
function parseQtdKg(raw: string | undefined): number {
  const v = parsePercent(raw || '')
  if (v === null || v <= 0) return 0
  return Math.round(v)
}

export function CartaoComprarDialog({
  open,
  onOpenChange,
  produtoId,
  produtoNome,
  unidade,
  quantidadeTotal,
  minimoDeCompra = DEFAULT_MINIMO_DE_COMPRA,
  cicloId,
  dataEntrega,
  chamadaId,
  onDistribuicaoGravada,
}: CartaoComprarDialogProps) {
  const { fornecedores } = useApp()
  const { user } = useAuth()
  const { toast } = useToast()

  // Modo padrão: POR PERCENTUAL (0.0.317). "Distribuir igualmente" deixou de
  // ser um modo e virou uma ação disponível nos dois modos.
  const [modo, setModo] = useState<ModoDistribuicao>('percentual')
  const [selecionados, setSelecionados] = useState<Set<string>>(new Set())
  const [percentuais, setPercentuais] = useState<Record<string, string>>({})
  const [quantidades, setQuantidades] = useState<Record<string, string>>({})
  const [salvos, setSalvos] = useState<CompraDistribuicaoRecord[]>([])
  const [vinculos, setVinculos] = useState<FornecedorProdutoRecord[]>([])
  const [maxPercentual, setMaxPercentual] = useState(PERCENTUAL_MAXIMO_PADRAO)
  const [maxInput, setMaxInput] = useState(String(PERCENTUAL_MAXIMO_PADRAO))
  const [dropdownSel, setDropdownSel] = useState('')
  const [carregando, setCarregando] = useState(false)
  const [salvando, setSalvando] = useState(false)
  const [recarregando, setRecarregando] = useState(false)
  const carregouRef = useRef(false)

  // Quantidade a COMPRAR (0.0.319): o total pedido arredondado PARA CIMA ao
  // próximo múltiplo do mínimo de compra do produto (975 com mín. 20 → 980;
  // múltiplo exato fica como está; mín. 1 = default, não altera nada). É a
  // quantidade BASE da distribuição: todos os kg do cartão derivam dela.
  const quantidadeBase = useMemo(
    () => arredondarAteMultiploMinimo(quantidadeTotal, minimoDeCompra),
    [quantidadeTotal, minimoDeCompra],
  )

  const carregar = useCallback(async () => {
    if (!produtoId || !cicloId) return
    let vivo = true
    setCarregando(true)
    try {
      const [vinculosCarregados, dists, maxSalvo] = await Promise.all([
        fornecedoresProdutoService.listByProduto(produtoId),
        compraDistribuicaoService.listByCicloProduto(cicloId, produtoId),
        compraConfigService.getPercentualMaximo(cicloId, produtoId),
      ])
      if (!vivo) return
      const idsVinculados = new Set(vinculosCarregados.map((v) => v.fornecedor_id))
      const idsComLinhas = new Set(dists.map((d) => d.fornecedor_id))
      const todos = new Set([...idsVinculados, ...idsComLinhas])
      setSalvos(dists)
      setVinculos(vinculosCarregados)
      setSelecionados(todos)
      setMaxPercentual(maxSalvo)
      setMaxInput(formatPercent(maxSalvo))
      // Percentuais salvos (gravados SEMPRE desde 0.0.315, em qualquer modo).
      // Linha sem percentual gravado (versões antigas): deriva o percentual da
      // QUANTIDADE gravada — round(qtd/total×100) — para o kg recalculado bater
      // exatamente com a linha gravada. Antes re-inventava com dividirInteiro do
      // máximo na ordem do Set, o que desalinha percentual ↔ quantidade gravada.
      const percs: Record<string, string> = {}
      for (const d of dists) {
        if (typeof d.percentual === 'number' && d.percentual > 0) {
          percs[d.fornecedor_id] = formatPercent(d.percentual)
        } else if (quantidadeBase > 0 && d.quantidade > 0) {
          percs[d.fornecedor_id] = String(Math.round((d.quantidade / quantidadeBase) * 100))
        }
      }
      setPercentuais(percs)
      // Linha legada sem percentual: derivado da QUANTIDADE gravada — a base do
      // cartão é a quantidade ARREDONDADA (0.0.319), então o percentual da linha
      // é qtd ÷ QUANTIDADE A COMPRAR × 100 (e o kg recalculado bate exato).
      // Quantidades em kg por fornecedor — fonte da verdade no modo
      // "Por quantidade": reabrir a compra carrega os kg digitados.
      // ARREDONDAMENTO DE PARCELA (0.0.321): mesmo o kg vindo da linha gravada
      // (compra de versão anterior, ou linha legada sem percentual) passa pela
      // regra do módulo do mínimo de compra — PARACIMA ao múltiplo, igual aos
      // demais caminhos que geram kg no cartão.
      const qtds: Record<string, string> = {}
      for (const d of dists) {
        qtds[d.fornecedor_id] = formatQty(
          arredondarParcelaAteMultiploMinimo(d.quantidade, minimoDeCompra),
        )
      }
      setQuantidades(qtds)
      const modos = new Set(dists.map((d) => d.modo))
      // 'igual' deixou de existir como modo (0.0.317) → reabre em percentual
      setModo(modos.has('quantidade') && modos.size === 1 ? 'quantidade' : 'percentual')
    } catch {
      if (vivo) toast({ title: 'Erro ao carregar distribuição salva', variant: 'destructive' })
    } finally {
      if (vivo) setCarregando(false)
    }
    return () => {
      vivo = false
    }
  }, [produtoId, cicloId, quantidadeBase, toast])

  // Carga do cartão: vínculos fornecedor↔produto + linhas salvas + percentual
  // máximo salvo (por ciclo+produto, padrão 125%). Abre com a COMPRA JÁ GRAVADA
  // carregada (fornecedores marcados, percentuais e kg atuais).
  useEffect(() => {
    if (!open || !produtoId || !cicloId) return
    if (carregouRef.current) return
    carregouRef.current = true
    carregar()
  }, [open, produtoId, cicloId, carregar])

  // Reset ao fechar
  useEffect(() => {
    if (open) return
    carregouRef.current = false
    setSelecionados(new Set())
    setPercentuais({})
    setQuantidades({})
    setSalvos([])
    setVinculos([])
    setModo('percentual')
    setMaxPercentual(PERCENTUAL_MAXIMO_PADRAO)
    setMaxInput(String(PERCENTUAL_MAXIMO_PADRAO))
    setDropdownSel('')
  }, [open])

  // Lista do produto (vínculo persistente) + fornecedores vindos só de linhas
  // gravadas de versões anteriores, em ordem alfabética
  const listaProduto = useMemo(() => {
    const ids = new Set(vinculos.map((v) => v.fornecedor_id))
    for (const s of salvos) {
      if (s.fornecedor_id) ids.add(s.fornecedor_id)
    }
    return [...ids]
      .map((id) => fornecedores.find((f) => f.id === id))
      .filter((f): f is NonNullable<typeof f> => Boolean(f))
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))
  }, [vinculos, salvos, fornecedores])

  // Dropdown: TODOS os fornecedores em ordem alfabética (exclui os já na lista)
  const dropdownFornecedores = useMemo(
    () =>
      [...fornecedores]
        .filter((f) => !listaProduto.some((p) => p.id === f.id))
        .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')),
    [fornecedores, listaProduto],
  )

  const totalPercentual = useMemo(() => {
    let total = 0
    for (const id of selecionados) {
      const v = parsePercent(percentuais[id] || '')
      if (v !== null && v > 0) total += v
    }
    return Math.round(total * 100) / 100
  }, [selecionados, percentuais])

  // Total Comprado e % Comprado em TEMPO REAL: o Total Comprado é a SOMA dos kg
  // efetivamente distribuídos aos fornecedores selecionados, derivados do
  // PERCENTUAL de cada linha (fonte da verdade no cartão — 0.0.312; editar kg
  // atualiza o percentual da linha em tempo real, então a conta continua certa
  // no modo "Por quantidade"). O % Comprado é Total Comprado ÷ Total a Comprar
  // × 100 — a base é a quantidade ARREDONDADA ao mínimo de compra (0.0.319).
  const calcularQuantidade = useCallback(
    (fornecedorId: string): number =>
      arredondarParcelaAteMultiploMinimo(
        calcularQuantidadeKg(percentuais[fornecedorId], quantidadeBase),
        minimoDeCompra,
      ),
    [percentuais, quantidadeBase, minimoDeCompra],
  )

  const totalCompradoAtual = useMemo(
    () => [...selecionados].reduce((soma, id) => soma + calcularQuantidade(id), 0),
    [selecionados, calcularQuantidade],
  )
  const pctCompradoAtual = quantidadeBase > 0 ? (totalCompradoAtual / quantidadeBase) * 100 : 0

  // Nota do arredondamento de PARCELA (0.0.321): visível quando alguma parcela
  // de fornecedor foi elevada ao módulo do mínimo de compra (mínimo > 1).
  const parcelasArredondadas = useMemo(
    () => temParcelaArredondada(percentuais, selecionados, quantidadeBase, minimoDeCompra),
    [percentuais, selecionados, quantidadeBase, minimoDeCompra],
  )

  // Soma acima do máximo = AVISO (não bloqueia): salvar continua permitido.
  const acimaDoMaximo = totalPercentual > maxPercentual
  const semPercentuais = selecionados.size === 0 || totalPercentual <= 0
  // Modo "Por quantidade": mesma trava de validade — precisa de pelo menos
  // um fornecedor selecionado com kg > 0. O máximo (%/kg) NÃO trava: acima
  // dele é só aviso amarelo, e o salvar segue permitido.
  const semQuantidades = selecionados.size === 0 || totalCompradoAtual <= 0

  // MODO EDIÇÃO: há distribuição já gravada para este ciclo+produto (o produto
  // aparece "Comprado" na tabela). O cartão abre carregado e salva por cima —
  // o rótulo/badge deixam o caminho de edição explícito na tela.
  const modoEdicao = salvos.length > 0

  // Modo PERCENTUAL: editar % atualiza o campo de KG da mesma linha em tempo
  // real (duas visões da mesma distribuição — 0.0.317).
  const handlePercentualChange = (fornecedorId: string, raw: string) => {
    setPercentuais((prev) => ({ ...prev, [fornecedorId]: raw }))
    const p = parsePercent(raw)
    // Parcela no módulo do mínimo (0.0.321): o kg exibido/derivado é sempre
    // arredondado PARA CIMA ao múltiplo do mínimo de compra.
    const kg =
      p !== null && p > 0
        ? arredondarParcelaAteMultiploMinimo(
            calcularQuantidadeKg(raw, quantidadeBase),
            minimoDeCompra,
          )
        : 0
    setQuantidades((prev) => ({ ...prev, [fornecedorId]: formatQty(kg) }))
  }

  // Modo QUANTIDADE: editar KG atualiza o campo de % da mesma linha em tempo
  // real (qtd ÷ Total a Comprar × 100, base arredondada — 0.0.319) — e o % é o
  // que é gravado, então as duas visões continuam casadas ao reabrir a compra.
  const handleQuantidadeChange = (fornecedorId: string, raw: string) => {
    setQuantidades((prev) => ({ ...prev, [fornecedorId]: raw }))
    // Parcela no módulo do mínimo (0.0.321): o kg digitado é arredondado PARA
    // CIMA ao múltiplo do mínimo de compra — o valor efetivo é o arredondado.
    const kg = arredondarParcelaAteMultiploMinimo(parseQtdKg(raw), minimoDeCompra)
    const perc = kg > 0 ? formatPercent(derivarPercentualDaQuantidade(kg, quantidadeBase)) : ''
    setPercentuais((prev) => ({ ...prev, [fornecedorId]: perc }))
  }

  // "Distribuir igualmente" é uma AÇÃO (não um modo): divide o MÁXIMO em
  // percentuais INTEIROS (125 em 3 → 42/42/41, sobra no último — 0.0.311) e
  // atualiza percentuais E quantidades juntas (0.0.317: a distribuição igual
  // afeta as duas opções).
  const aplicarDistribuicaoIgual = () => {
    const n = selecionados.size
    if (n === 0) return
    const partes = dividirInteiro(Math.round(maxPercentual), n)
    const nextP: Record<string, string> = {}
    const nextQ: Record<string, string> = {}
    ;[...selecionados].forEach((id, i) => {
      // Parcela no módulo do mínimo (0.0.321): o kg da linha é arredondado
      // PARA CIMA ao múltiplo do mínimo de compra (o percentual fica o da
      // divisão igual inteira; o kg resultante sobe para o módulo).
      nextP[id] = String(partes[i])
      nextQ[id] = formatQty(
        arredondarParcelaAteMultiploMinimo(
          calcularQuantidadeKg(nextP[id], quantidadeBase),
          minimoDeCompra,
        ),
      )
    })
    setPercentuais(nextP)
    setQuantidades(nextQ)
  }

  const gravarMaxPercentual = (valor: number) => {
    compraConfigService
      .salvarPercentualMaximo({ cicloId, produtoId, percentualMaximo: valor, criadoPor: user?.id })
      .catch(() =>
        toast({
          title: 'Erro ao salvar o percentual máximo',
          variant: 'destructive',
        }),
      )
  }

  const handleMaxBlur = () => {
    const v = parsePercent(maxInput)
    if (v !== null && v > 0 && v !== maxPercentual) {
      setMaxPercentual(v)
      gravarMaxPercentual(v)
    } else {
      setMaxInput(formatPercent(maxPercentual))
    }
  }

  // Dropdown → INCLUI o fornecedor na lista do produto (vínculo persistente)
  const incluirFornecedor = async (fornecedorId: string) => {
    setDropdownSel('')
    if (!fornecedorId || listaProduto.some((f) => f.id === fornecedorId)) return
    const nome = fornecedores.find((f) => f.id === fornecedorId)?.nome || ''
    try {
      const vinculo = await fornecedoresProdutoService.create(fornecedorId, produtoId)
      setVinculos((prev) => [...prev, vinculo])
    } catch {
      // Vínculo pode já existir (índice único) — segue com inclusão local
      setVinculos((prev) => [
        ...prev,
        { id: `local-${fornecedorId}`, fornecedor_id: fornecedorId, produto_id: produtoId },
      ])
    }
    // Entra na compra marcado; percentual: divisão igual INTEIRA do máximo
    // quando a lista ainda não tem percentuais, senão vazio para edição manual
    const jaTemPerc = [...selecionados].some((id) => parsePercent(percentuais[id] || '') !== null)
    const percNovo = jaTemPerc ? '' : String(Math.round(maxPercentual))
    setSelecionados((prev) => new Set(prev).add(fornecedorId))
    setPercentuais((prev) => ({ ...prev, [fornecedorId]: percNovo }))
    // A coluna de kg acompanha o percentual da linha (duas visões da mesma
    // distribuição — 0.0.317): entra já com o kg derivado (base arredondada),
    // também no módulo do mínimo de compra (0.0.321).
    setQuantidades((prev) => ({
      ...prev,
      [fornecedorId]: formatQty(
        arredondarParcelaAteMultiploMinimo(
          calcularQuantidadeKg(percNovo, quantidadeBase),
          minimoDeCompra,
        ),
      ),
    }))
    if (nome) toast({ title: `${nome} incluído na lista do produto` })
  }

  // Lixeira → REMOVE o fornecedor da lista do produto (apaga o vínculo
  // persistente) e o tira da compra atual
  const removerVinculo = async (fornecedorId: string) => {
    const vinculo = vinculos.find((v) => v.fornecedor_id === fornecedorId)
    if (vinculo) {
      try {
        await fornecedoresProdutoService.delete(vinculo.id)
      } catch {
        toast({ title: 'Erro ao remover o fornecedor da lista', variant: 'destructive' })
        return
      }
    }
    setVinculos((prev) => prev.filter((v) => v.fornecedor_id !== fornecedorId))
    setSelecionados((prev) => {
      const next = new Set(prev)
      next.delete(fornecedorId)
      return next
    })
    setPercentuais((prev) => {
      const next = { ...prev }
      delete next[fornecedorId]
      return next
    })
    setQuantidades((prev) => {
      const next = { ...prev }
      delete next[fornecedorId]
      return next
    })
    const nome = fornecedores.find((f) => f.id === fornecedorId)?.nome || 'Fornecedor'
    toast({ title: `${nome} removido da lista do produto` })
  }

  const excluirDistribuicao = async () => {
    if (salvos.length === 0) return
    setSalvando(true)
    try {
      await compraDistribuicaoService.salvarDistribuicao({
        cicloId,
        dataEntrega,
        chamadaId,
        produtoId,
        unidade,
        criadoPor: user?.id,
        linhas: [],
      })
      setSalvos([])
      setSelecionados(new Set())
      setPercentuais({})
      setQuantidades({})
      setModo('percentual')
      toast({ title: 'Distribuição excluída' })
      onDistribuicaoGravada()
      onOpenChange(false)
    } catch {
      toast({ title: 'Erro ao excluir a distribuição', variant: 'destructive' })
    } finally {
      setSalvando(false)
    }
  }

  const gravar = async () => {
    if (selecionados.size === 0) return
    if (semPercentuais) {
      toast({
        title: 'Percentuais inválidos',
        description: 'Marque pelo menos um fornecedor com percentual maior que zero.',
        variant: 'destructive',
      })
      return
    }
    setSalvando(true)
    try {
      const linhas = [...selecionados]
        .sort((a, b) => {
          const fa = fornecedores.find((f) => f.id === a)?.nome || ''
          const fb = fornecedores.find((f) => f.id === b)?.nome || ''
          return fa.localeCompare(fb, 'pt-BR')
        })
        .map((fornecedorId) => ({
          fornecedorId,
          quantidade: calcularQuantidade(fornecedorId),
          // 0.0.315: percentual gravado SEMPRE, em qualquer modo — é a fonte do
          // kg exibido ao reabrir e mantém cartão e seção alinhados.
          percentual: parsePercent(percentuais[fornecedorId] || '') ?? 0,
          modo,
        }))
      // SALVA POR CIMA: atualiza as linhas já gravadas (não duplica registros)
      const gravadas = await compraDistribuicaoService.salvarDistribuicao({
        cicloId,
        dataEntrega,
        chamadaId,
        produtoId,
        unidade,
        criadoPor: user?.id,
        linhas,
      })
      setSalvos(gravadas)
      toast({ title: 'Distribuição gravada' })
      onDistribuicaoGravada()
      onOpenChange(false)
    } catch {
      toast({ title: 'Erro ao gravar a distribuição', variant: 'destructive' })
    } finally {
      setSalvando(false)
    }
  }

  // BLOCO C — Cancelar: descarta as alterações da sessão e recarrega do banco
  // a distribuição gravada do ciclo (ou o estado vazio), sem gravar nada.
  const cancelar = async () => {
    if (recarregando) return
    setRecarregando(true)
    try {
      const dists = await compraDistribuicaoService.listByCicloProduto(cicloId, produtoId)
      setSalvos(dists)
      if (dists.length === 0) {
        setSelecionados(new Set())
        setPercentuais({})
        setQuantidades({})
        setModo('percentual')
      } else {
        setSelecionados(new Set(dists.map((d) => d.fornecedor_id)))
        // Mesma regra do carregar: percentual gravado; sem percentual (linha
        // legada), deriva da QUANTIDADE gravada para o kg bater com a linha
        // (base = quantidade ARREDONDADA — 0.0.319).
        const percs: Record<string, string> = {}
        for (const d of dists) {
          if (typeof d.percentual === 'number' && d.percentual > 0) {
            percs[d.fornecedor_id] = formatPercent(d.percentual)
          } else if (quantidadeBase > 0 && d.quantidade > 0) {
            percs[d.fornecedor_id] = String(Math.round((d.quantidade / quantidadeBase) * 100))
          } else {
            percs[d.fornecedor_id] = '0'
          }
        }
        setPercentuais(percs)
        // Mesma regra do carregar: 'igual' deixou de existir (0.0.317)
        const modos = new Set(dists.map((d) => d.modo))
        setModo(modos.has('quantidade') && modos.size === 1 ? 'quantidade' : 'percentual')
      }
      onDistribuicaoGravada()
      onOpenChange(false)
    } catch {
      toast({ title: 'Erro ao recarregar a distribuição gravada', variant: 'destructive' })
      onOpenChange(false)
    } finally {
      setRecarregando(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl max-h-[90vh] flex flex-col">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <DialogTitle>
              {modoEdicao ? 'Editar compra — ' : 'Comprar — '}
              {produtoNome}
            </DialogTitle>
            {modoEdicao && (
              <Badge className="bg-amber-100 text-amber-700 border border-amber-300 hover:bg-amber-100">
                Editando distribuição gravada
              </Badge>
            )}
          </div>
          <DialogDescription asChild>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
              <span>
                Total a Comprar:{' '}
                <span className="font-mono font-semibold text-foreground">
                  {formatQty(quantidadeBase)}
                </span>{' '}
                {unidade}
                {quantidadeBase !== Math.round(quantidadeTotal) && (
                  <span className="text-xs text-muted-foreground">
                    {' '}
                    (pedido {formatQty(quantidadeTotal)} arredondado ao múltiplo de{' '}
                    {formatQty(Math.max(minimoDeCompra, 1))})
                  </span>
                )}
              </span>
              <span>
                Total Comprado:{' '}
                <span
                  className={cn(
                    'font-mono font-semibold',
                    totalCompradoAtual > 0 ? 'text-emerald-700' : 'text-muted-foreground',
                  )}
                >
                  {formatQty(totalCompradoAtual)}
                </span>{' '}
                {unidade}
                {parcelasArredondadas && (
                  <span className="text-xs text-muted-foreground">
                    {' '}
                    (parcelas {NOTA_PARCELA_ARREDONDADA} {formatQty(Math.max(minimoDeCompra, 1))})
                  </span>
                )}
              </span>
              <span>
                % Comprado:{' '}
                <span
                  className={cn(
                    'font-mono font-semibold',
                    acimaDoMaximo
                      ? 'text-amber-600'
                      : pctCompradoAtual > 0
                        ? 'text-emerald-700'
                        : 'text-muted-foreground',
                  )}
                >
                  {formatPercent(pctCompradoAtual)}%{acimaDoMaximo && ' ⚠'}
                </span>
              </span>
            </div>
          </DialogDescription>
        </DialogHeader>

        {carregando ? (
          <div className="py-8 text-center text-sm text-muted-foreground">Carregando…</div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={modo === 'percentual' ? 'default' : 'outline'}
                onClick={() => setModo('percentual')}
              >
                Por percentual
              </Button>
              <Button
                type="button"
                size="sm"
                variant={modo === 'quantidade' ? 'default' : 'outline'}
                onClick={() => setModo('quantidade')}
              >
                Por quantidade
              </Button>
              {/* Distribuir igualmente é uma AÇÃO (0.0.317): disponível em
                  qualquer modo — atualiza percentuais e quantidades juntas */}
              <Button type="button" size="sm" variant="outline" onClick={aplicarDistribuicaoIgual}>
                Distribuir igualmente
              </Button>
              <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                Máx. (%)
                <Input
                  className="h-8 w-20 text-right text-sm"
                  inputMode="decimal"
                  value={maxInput}
                  onChange={(e) => setMaxInput(e.target.value)}
                  onBlur={handleMaxBlur}
                  aria-label="Percentual máximo"
                />
              </label>
            </div>

            {/* Dropdown: TODOS os fornecedores em ordem alfabética — selecionar
                INCLUI na lista do produto (vínculo persistente) */}
            <div className="flex items-center gap-2">
              <Select value={dropdownSel} onValueChange={incluirFornecedor}>
                <SelectTrigger className="w-full" aria-label="Buscar fornecedor">
                  <SelectValue placeholder="Buscar fornecedor…" />
                </SelectTrigger>
                <SelectContent>
                  {dropdownFornecedores.length === 0 ? (
                    <div className="p-3 text-center text-sm text-muted-foreground">
                      Todos os fornecedores já estão na lista do produto.
                    </div>
                  ) : (
                    dropdownFornecedores.map((f) => (
                      <SelectItem key={f.id} value={f.id}>
                        {f.nome}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
            </div>

            {/* Lista do produto: checkbox marca quem participa desta compra; */}
            {/* lixeira remove o vínculo persistente do produto */}
            <ScrollArea className="h-[240px] rounded-md border">
              <div className="divide-y">
                {listaProduto.length === 0 && (
                  <div className="p-4 text-center text-sm text-muted-foreground">
                    Nenhum fornecedor na lista deste produto. Use o dropdown acima para incluir — a
                    lista fica salva para as próximas compras.
                  </div>
                )}
                {listaProduto.map((f) => {
                  const marcado = selecionados.has(f.id)
                  return (
                    <div key={f.id} className="flex items-center gap-3 px-3 py-2">
                      <Checkbox
                        checked={marcado}
                        onCheckedChange={() =>
                          setSelecionados((prev) => {
                            const next = new Set(prev)
                            if (next.has(f.id)) next.delete(f.id)
                            else next.add(f.id)
                            return next
                          })
                        }
                        aria-label={`Selecionar ${f.nome}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{f.nome}</div>
                        <Badge
                          variant="outline"
                          className={cn(
                            'text-[10px] px-1.5 py-0',
                            f.vinculo === 'EXTERNO'
                              ? 'text-amber-600 border-amber-300'
                              : 'text-emerald-700 border-emerald-300',
                          )}
                        >
                          {f.vinculo}
                        </Badge>
                      </div>
                      {/* Duas visões da mesma distribuição (0.0.317): a coluna
                          editável acompanha o modo (% no modo percentual, kg no
                          modo quantidade) e a outra coluna mostra o valor
                          derivado — editar um lado atualiza o outro. */}
                      {marcado && (
                        <>
                          <div className="w-24 flex items-center gap-1">
                            <Input
                              className="h-8 text-right text-sm"
                              inputMode="decimal"
                              value={percentuais[f.id] ?? ''}
                              placeholder="0"
                              disabled={modo === 'quantidade'}
                              onChange={(e) => handlePercentualChange(f.id, e.target.value)}
                              aria-label={`Percentual de ${f.nome}`}
                            />
                            <span className="text-xs text-muted-foreground">%</span>
                          </div>
                          <div className="w-24 flex items-center gap-1">
                            <Input
                              className="h-8 text-right text-sm"
                              inputMode="decimal"
                              value={quantidades[f.id] ?? ''}
                              placeholder="0"
                              disabled={modo === 'percentual'}
                              onChange={(e) => handleQuantidadeChange(f.id, e.target.value)}
                              aria-label={`Quantidade em kg de ${f.nome}`}
                            />
                            <span className="text-xs text-muted-foreground">{unidade}</span>
                          </div>
                        </>
                      )}
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        onClick={() => removerVinculo(f.id)}
                        disabled={salvando}
                        aria-label={`Remover ${f.nome} da lista do produto`}
                        title="Remover da lista do produto"
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  )
                })}
              </div>
            </ScrollArea>

            {/* Soma nas DUAS visões (0.0.317), com os avisos amarelos (não
                trava): % acima do máximo e/ou kg acima do total pedido. */}
            <div
              className={cn(
                'text-xs font-medium',
                acimaDoMaximo || totalCompradoAtual > quantidadeBase
                  ? 'text-amber-600'
                  : semPercentuais
                    ? 'text-destructive'
                    : 'text-muted-foreground',
              )}
            >
              Soma dos percentuais: {formatPercent(totalPercentual)}%
              {acimaDoMaximo && (
                <span> (acima do máximo de {formatPercent(maxPercentual)}% — pode salvar)</span>
              )}
              {' · '}
              Soma das quantidades: {formatQty(totalCompradoAtual)} {unidade}
              {totalCompradoAtual > quantidadeBase && (
                <span>
                  {' '}
                  (acima do total a comprar de {formatQty(quantidadeBase)} {unidade} — pode salvar)
                </span>
              )}
            </div>
          </>
        )}

        <DialogFooter className="gap-2 sm:gap-0">
          {salvos.length > 0 && (
            <Button
              type="button"
              variant="destructive"
              onClick={excluirDistribuicao}
              disabled={salvando}
            >
              Excluir distribuição
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            onClick={cancelar}
            disabled={salvando || recarregando}
          >
            {recarregando ? 'Cancelando…' : 'Cancelar'}
          </Button>
          <Button
            type="button"
            onClick={gravar}
            disabled={
              salvando ||
              selecionados.size === 0 ||
              (modo === 'quantidade' ? semQuantidades : semPercentuais)
            }
          >
            {salvando ? 'Gravando…' : modoEdicao ? 'Salvar alterações' : 'Confirmar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
