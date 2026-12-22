# Quarantaine — données brutes DGDDI

**Statut : QUARANTAINE — NE PAS PUBLIER.**

Le fichier `dgddi_dau_2015_2026.csv` de ce dossier est un fichier de données
historiques hérité dont la comparaison indépendante réalisée le 22 décembre 2026
avec le jeu officiel **Eurostat Comext `ds-045409`** (données déclarées par la
DGDDI, mis à jour le 16 décembre 2026) révèle des écarts majeurs :

- **Total 2024 (`FR`, NC8 `27090090`, import)** : `25,02 Md€` / `39,40 Mt` (valeurs rondes) dans le CSV contre `27,41 Md€` / `46,98 Mt` (`EXT_EA`) dans Comext (`-16,1 %` en tonnage) ;
- **Écarts par partenaire (2024, valeur EUR)** : États-Unis `-14,2 %`, Kazakhstan `+39,3 %`, Nigéria `-38,1 %` ;
- **Total 2023** : `40,80 Mt` dans le CSV contre `47,87 Mt` dans Comext (`-14,8 %`) ;
- Les identifiants `DAU-FR-*` présents dans le fichier ne correspondent pas à des publications open data officielles (les statistiques publiques DGDDI sont agrégées) ;
- La licence, la publication d'origine et la date d'extraction ne sont pas établies.

Conformément à la politique de provenance ([`docs/data-provenance.md`](../../../../docs/data-provenance.md))
et à `data/provenance.json`, ce fichier :

- n'est chargé par aucun flux par défaut ;
- reste en quarantaine et ne doit **pas** être publié par les API, la carte ou les exports ;
- est remplacé par les connecteurs live (`server/ingestion/sources/dgddi/` via Comext `ds-045409` / `data.economie.gouv.fr` et `server/ingestion/sources/eurostat/`).
