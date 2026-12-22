# Stratégie de tests et état des vérifications

## Couverture attendue

- **Unitaires :** normalisation, classification, unités, périodes, validation, pays inconnus et erreurs de connecteurs.
- **Intégration :** PostgreSQL/PostGIS isolé, migrations base vierge/mise à niveau, transactions et persistance; ingestion à partir de fixtures archivées avec provenance; lecture par l’API.
- **Interface :** états de données indisponibles/périmées, filtres, export, visualisations, navigation et mode hors ligne.
- **Staging :** configuration, migrations, sources, redémarrage, sauvegarde et restauration.

Les tests sur données externes doivent être contrôlés et reproductibles; la suite unitaire ne doit pas dépendre de la disponibilité continue des fournisseurs.

## Tests ciblés ajoutés

- `tests/products_normalization.test.ts` vérifie qu’un code NC8 inconnu n’est plus classé comme pétrole brut et qu’une observation normalisée n’obtient pas `CONFIRMED` par le seul appariement du code.
- `tests/admin_auth.test.ts` couvre la validation du jeton administrateur.

## Exécution

Installer les dépendances décrites par le dépôt, puis exécuter :

```sh
npm ci
npm test
npm run lint
npm run build
```

Le dépôt utilise `npm` avec `package-lock.json` comme référence unique pour le développement local, la CI et le `Dockerfile`. `npm ci`, `npm test`, `npm run lint` et `npm run build` doivent réussir sans contournement de peer dependencies.

Les tests PostgreSQL/PostGIS, les tests de connecteurs réels, la recette PWA, le staging et les essais de sauvegarde/restauration ne sont pas encore présents ou n’ont pas été exécutés. Ne pas les marquer réussis sans preuve.
