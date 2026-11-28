migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('compra_distribuicao')
    const modoField = col.fields.getByName('modo')
    if (modoField) {
      modoField.values = ['igual', 'percentual', 'quantidade']
      modoField.maxSelect = 1
      app.save(col)
    }
  },
  (app) => {
    const col = app.findCollectionByNameOrId('compra_distribuicao')
    const modoField = col.fields.getByName('modo')
    if (modoField) {
      modoField.values = ['igual', 'percentual']
      modoField.maxSelect = 1
      app.save(col)
    }
  },
)
