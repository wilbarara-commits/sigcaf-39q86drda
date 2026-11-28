// 0153: Adiciona o campo "minimo_de_compra" (number) à coleção de produtos.
// O mínimo é expresso em UNIDADES (un) — não é kg nem percentual — e vazio
// significa "sem mínimo definido". Idempotente: não recria o campo se existir
// e não altera nenhum registro existente.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('produtos')
    if (!col.fields.getByName('minimo_de_compra')) {
      col.fields.add(new NumberField({ name: 'minimo_de_compra', min: 0, onlyInt: false }))
      app.save(col)
    }
  },
  (app) => {
    const col = app.findCollectionByNameOrId('produtos')
    if (col.fields.getByName('minimo_de_compra')) {
      col.fields.removeByName('minimo_de_compra')
      app.save(col)
    }
  },
)
