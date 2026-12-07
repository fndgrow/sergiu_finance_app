/// <reference path="../pb_data/types.d.ts" />
/* "Solduri verificate" (7 December 2026): an administrator confirms that the balances in the app equal the real ones.
   Each confirmation keeps the date, who confirmed and the balances of that moment. Administrators read and add;
   nobody edits or deletes (a history). */
migrate((app) => {
  var DIR = '@request.auth.collectionName = "utilizatori" && @request.auth.rol = "Director" && @request.auth.status != "Inactiv"';
  var users = app.findCollectionByNameOrId("utilizatori");
  function t(name) { return { type: "text", name: name, max: 500 }; }
  var c = new Collection({
    type: "base", name: "egalizari",
    listRule: DIR, viewRule: DIR, createRule: DIR, updateRule: null, deleteRule: null,
    fields: [t("data"), t("nota"), t("deCine"), { type: "number", name: "cont" }, { type: "number", name: "firma" }, { type: "json", name: "casa", maxSize: 20000 },
      { type: "relation", name: "by", collectionId: users.id, maxSelect: 1, cascadeDelete: false },
      { type: "autodate", name: "created", onCreate: true, onUpdate: false }]
  });
  app.save(c);
}, (app) => {
  try { app.delete(app.findCollectionByNameOrId("egalizari")); } catch (e) {}
});
