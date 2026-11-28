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
 * Modo "Por quantidade" (0.0.316): o comprador edita os KG por fornecedor
 * diretamente (o percentual fica exibido como derivado, qtd ÷ total × 100).
 * "Distribuir igualmente" neste modo divide o TOTAL PEDIDO em kg inteiros
 * (4 kg em 3 → 2/1/1, sobra nos primeiros). A quantidade digitada é a fonte
 * da verdade gravada e o percentual correspondente é derivado e persistido
 * junto (nunca re-inventado — 0.0.315). Acima do máximo: aviso, não trava.
 */

type ModoDistribuicao = 'igual' | 'percentual' | 'quantidade'

interface CartaoComprarDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  produtoId: string
  produtoNome: string
  unidade: string
  quantidadeTotal: number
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
 * quantidade gravada.
 */
function derivarPercentualDaQuantidade(qtd: number, quantidadeTotal: number): number {
  if (qtd <= 0 || quantidadeTotal <= 0) return 0
  return Math.round((qtd / quantidadeTotal) * 10000) / 100
}

/** KG INTEIROS: arredonda para o inteiro mais próximo (mesma conta das linhas). */
function calcularQuantidadeKg(percentualStr: string | undefined, quantidadeTotal: number): number {
  const p = parsePercent(percentualStr || '')
  if (p === null || p <= 0 || quantidadeTotal <= 0) return 0
  return Math.round((p / 100) * quantidadeTotal)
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
  cicloId,
  dataEntrega,
  chamadaId,
  onDistribuicaoGravada,
}: CartaoComprarDialogProps) {
  const { fornecedores } = useApp()
  const { user } = useAuth()
  const { toast } = useToast()

  const [modo, setModo] = useState<ModoDistribuicao>('igual')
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
        } else if (quantidadeTotal > 0 && d.quantidade > 0) {
          percs[d.fornecedor_id] = String(Math.round((d.quantidade / quantidadeTotal) * 100))
        }
      }
      setPercentuais(percs)
      // Quantidades em kg por fornecedor — fonte da verdade no modo
      // "Por quantidade": reabrir a compra carrega os kg digitados.
      const qtds: Record<string, string> = {}
      for (const d of dists) {
        qtds[d.fornecedor_id] = formatQty(d.quantidade)
      }
      setQuantidades(qtds)
      const modos = new Set(dists.map((d) => d.modo))
      setModo(
        modos.has('quantidade') && modos.size === 1
          ? 'quantidade'
          : modos.has('percentual') && modos.size === 1
            ? 'percentual'
            : 'igual',
      )
    } catch {
      if (vivo) toast({ title: 'Erro ao carregar distribuição salva', variant: 'destructive' })
    } finally {
      if (vivo) setCarregando(false)
    }
    return () => {
      vivo = false
    }
  }, [produtoId, cicloId, quantidadeTotal, toast])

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
    setModo('igual')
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
  // efetivamente distribuídos aos fornecedores selecionados (mesma função de
  // cálculo das linhas — kg inteiros), NÃO o máximo aplicado ao total pedido.
  // O % Comprado é Total Comprado ÷ Total Pedido × 100.
  const calcularQuantidade = useCallback(
    (fornecedorId: string): number =>
      modo === 'quantidade'
        ? parseQtdKg(quantidades[fornecedorId])
        : calcularQuantidadeKg(percentuais[fornecedorId], quantidadeTotal),
    [modo, percentuais, quantidades, quantidadeTotal],
  )

  const totalCompradoAtual = useMemo(
    () => [...selecionados].reduce((soma, id) => soma + calcularQuantidade(id), 0),
    [selecionados, calcularQuantidade],
  )
  const pctCompradoAtual = quantidadeTotal > 0 ? (totalCompradoAtual / quantidadeTotal) * 100 : 0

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

  // Distribuir igualmente no modo "Por quantidade": divide o TOTAL PEDIDO em
  // kg inteiros entre os selecionados (4 kg em 3 → 2/1/1; a sobra fica nos
  // primeiros) — mesma regra de inteiros do modo percentual (0.0.311).
  const aplicarIgualQuantidade = () => {
    const n = selecionados.size
    if (n === 0) return
    const partes = dividirInteiro(Math.round(quantidadeTotal), n)
    const next: Record<string, string> = {}
    ;[...selecionados].forEach((id, i) => {
      next[id] = String(partes[i])
    })
    setQuantidades(next)
  }

  const aplicarDistribuicaoIgual = () => {
    const n = selecionados.size
    if (n === 0) return
    // Percentuais INTEIROS que fecham exatamente no máximo: 125 em 3 → 42/42/41
    const partes = dividirInteiro(Math.round(maxPercentual), n)
    const next: Record<string, string> = {}
    ;[...selecionados].forEach((id, i) => {
      next[id] = String(partes[i])
    })
    setPercentuais(next)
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
    // quando a lista ainda não tem percentuais, senão 0 para edição manual
    const jaTemPerc = [...selecionados].some((id) => parsePercent(percentuais[id] || '') !== null)
    setSelecionados((prev) => new Set(prev).add(fornecedorId))
    setPercentuais((prev) => ({
      ...prev,
      [fornecedorId]: jaTemPerc ? '' : String(Math.round(maxPercentual)),
    }))
    setQuantidades((prev) => ({ ...prev, [fornecedorId]: prev[fornecedorId] ?? '' }))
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
      setModo('igual')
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
    if (modo === 'quantidade') {
      if (semQuantidades) {
        toast({
          title: 'Quantidades inválidas',
          description: 'Marque pelo menos um fornecedor com quantidade maior que zero.',
          variant: 'destructive',
        })
        return
      }
    } else if (semPercentuais) {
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
          // 0.0.315: percentual gravado SEMPRE (não só no modo 'percentual') —
          // é a fonte do kg exibido ao reabrir e mantém cartão e seção alinhados.
          percentual:
            modo === 'quantidade'
              ? derivarPercentualDaQuantidade(calcularQuantidade(fornecedorId), quantidadeTotal)
              : (parsePercent(percentuais[fornecedorId] || '') ?? 0),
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
        setModo('igual')
      } else {
        setSelecionados(new Set(dists.map((d) => d.fornecedor_id)))
        // Mesma regra do carregar: percentual gravado; sem percentual (linha
        // legada), deriva da QUANTIDADE gravada para o kg bater com a linha.
        const percs: Record<string, string> = {}
        for (const d of dists) {
          if (typeof d.percentual === 'number' && d.percentual > 0) {
            percs[d.fornecedor_id] = formatPercent(d.percentual)
          } else if (quantidadeTotal > 0 && d.quantidade > 0) {
            percs[d.fornecedor_id] = String(Math.round((d.quantidade / quantidadeTotal) * 100))
          } else {
            percs[d.fornecedor_id] = '0'
          }
        }
        setPercentuais(percs)
        const modos = new Set(dists.map((d) => d.modo))
        setModo(
          modos.has('quantidade') && modos.size === 1
            ? 'quantidade'
            : modos.has('percentual') && modos.size === 1
              ? 'percentual'
              : 'igual',
        )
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
                Total Pedido:{' '}
                <span className="font-mono font-semibold text-foreground">
                  {formatQty(quantidadeTotal)}
                </span>{' '}
                {unidade}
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
                variant={modo === 'igual' ? 'default' : 'outline'}
                onClick={() => {
                  setModo('igual')
                  aplicarDistribuicaoIgual()
                }}
              >
                Distribuir igualmente
              </Button>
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
                      {marcado && (
                        <div className="w-24 flex items-center gap-1">
                          <Input
                            className="h-8 text-right text-sm"
                            inputMode="decimal"
                            value={percentuais[f.id] ?? ''}
                            placeholder="0"
                            onChange={(e) =>
                              setPercentuais((prev) => ({ ...prev, [f.id]: e.target.value }))
                            }
                            aria-label={`Percentual de ${f.nome}`}
                          />
                          <span className="text-xs text-muted-foreground">%</span>
                        </div>
                      )}
                      {marcado && modo !== 'quantidade' && (
                        <span className="w-20 text-right text-sm font-mono">
                          {formatQty(calcularQuantidade(f.id))}
                        </span>
                      )}
                      {marcado && modo === 'quantidade' && (
                        <>
                          <div className="w-24 flex items-center gap-1">
                            <Input
                              className="h-8 text-right text-sm"
                              inputMode="decimal"
                              value={quantidades[f.id] ?? ''}
                              placeholder="0"
                              onChange={(e) =>
                                setQuantidades((prev) => ({ ...prev, [f.id]: e.target.value }))
                              }
                              aria-label={`Quantidade em kg de ${f.nome}`}
                            />
                            <span className="text-xs text-muted-foreground">{unidade}</span>
                          </div>
                          <span className="w-20 text-right text-sm font-mono text-xs text-muted-foreground">
                            {formatPercent(
                              quantidadeTotal > 0
                                ? (calcularQuantidade(f.id) / quantidadeTotal) * 100
                                : 0,
                            )}
                            %
                          </span>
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

            {modo === 'quantidade' ? (
              <div
                className={cn(
                  'text-xs font-medium',
                  totalCompradoAtual > Math.round(quantidadeTotal)
                    ? 'text-amber-600'
                    : semQuantidades
                      ? 'text-destructive'
                      : 'text-muted-foreground',
                )}
              >
                Soma das quantidades: {formatQty(totalCompradoAtual)} {unidade}
                {totalCompradoAtual > Math.round(quantidadeTotal) && (
                  <span>
                    {' '}
                    (acima do total pedido de {formatQty(quantidadeTotal)} {unidade} — pode salvar)
                  </span>
                )}
              </div>
            ) : (
              <div
                className={cn(
                  'text-xs font-medium',
                  acimaDoMaximo
                    ? 'text-amber-600'
                    : semPercentuais
                      ? 'text-destructive'
                      : 'text-muted-foreground',
                )}
              >
                Soma dos percentuais: {formatPercent(totalPercentual)}%{' '}
                {acimaDoMaximo && (
                  <span>(acima do máximo de {formatPercent(maxPercentual)}% — pode salvar)</span>
                )}
              </div>
            )}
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
