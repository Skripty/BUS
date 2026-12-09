# Filibus Live — Chartres (prototype v0.7)

Carte 2D sombre du réseau Filibus avec petits véhicules colorés par ligne, déplacement calculé en continu à partir des horaires GTFS et fiche détaillée de la course sélectionnée.

## Nouveautés v0.7

- **Rendu haute résolution sur canvas** : les bus sont dessinés dans une couche Canvas 2D HiDPI, projetée sur la carte à chaque image. Cela conserve les coordonnées fractionnaires à faible zoom et évite la concurrence entre les transformations HTML des marqueurs et la caméra MapLibre.
- **Détection au clic sans marqueurs DOM** : le canvas laisse passer les événements vers la carte ; une détection de proximité sur les positions projetées sélectionne le bus le plus proche.
- **Orientation conforme au trajet** : le sens du véhicule est calculé avec une tangente vers l'avant du tracé ordonné par `stop_sequence`, au lieu d'une direction centrée susceptible de basculer sur les demi-tours.
- **Choix du sens de la géométrie amélioré** : l'orientation de chaque shape est choisie à partir du score complet de raccordement des arrêts et des pénalités de transitions, avec couverture des extrémités en départage.
- **Recalage GPS directionnel** : le cap GPS, lorsqu'il est présent, aide à choisir le bon segment et le bon trajet ; les nouvelles positions qui impliqueraient une marche arrière importante le long du trajet sont rejetées.
- **Correspondance de sélection réparée** : les fiches retrouvent désormais un bus par son identifiant d'affichage, alors que la collection interne est indexée par `trip_id`. La sélection et la progression du parcours utilisent la même recherche.
- **Tests supplémentaires** : comparaison de caps autour du nord et choix déterministe de l'orientation de la géométrie.

## Nouveautés v0.6

- **Mouvement sans double interpolation** : la position est recalculée directement sur la géométrie GTFS à chaque `requestAnimationFrame`, à partir de l'heure de service avec précision sous-seconde. L'ancien limiteur qui faisait « courir » le bus derrière une cible mobile est supprimé.
- **Horloge monotone** : l'animation utilise `performance.now()` ancré à l'heure locale au démarrage, ce qui évite les petits à-coups liés aux ajustements de l'horloge système.
- **Corrections GPS progressives** : les corrections sont fondues sur une durée proportionnelle à leur distance (au moins 3,5 s et au maximum 4 m/s), sans changer la vitesse de déplacement horaire entre les arrêts.
- **Animation allégée** : les références des éléments HTML sont mises en cache et les classes CSS ne sont modifiées que lorsque la sélection change, afin de réduire le travail du navigateur à chaque image.
- **Sélection de bus plus robuste** : le clic ne reconstruit plus tous les véhicules. Il conserve le bus sélectionné, met en évidence la forme exacte de son trajet et ouvre directement sa fiche avec les horaires et tous les arrêts de ce `trip_id`.
- **Protection du clic** : les événements pointeur du marqueur ne déclenchent plus la fermeture de la fiche par le clic global de la carte.
- **Progression des arrêts** : la barre du segment actif est remise à zéro sur les autres segments à chaque mise à jour.

## Nouveautés v0.5

- **Clic stable sur les bus** : le marqueur MapLibre possède maintenant une enveloppe extérieure fixe. MapLibre contrôle uniquement sa position géographique ; la rotation et les effets visuels sont appliqués à un élément intérieur. Le survol ne redimensionne plus la zone cliquable et ne modifie plus le transform de positionnement.
- **Transitions GPS sans téléportation** : les nouvelles positions deviennent des cibles ; la position affichée les rejoint progressivement le long de la géométrie du trajet, avec une vitesse de correction plafonnée à 12 m/s vers l'avant et 4 m/s vers l'arrière.
- **Filtrage des sauts GPS** : le recalage tient compte de la dernière correction GPS acceptée, et rejette les projections trop éloignées sur l'axe du trajet (plus de 900 m), en plus du contrôle de distance au tracé.
- **Fiche de trajet synchronisée** : la progression et le segment actif suivent désormais la position réellement affichée du véhicule, plutôt que la cible reçue.
- **Tests supplémentaires** : correction GPS de 100 m, limite de vitesse de rattrapage et absorption des micro-variations.

## Nouveautés v0.4

- **Bus affinés et colorés par ligne** : icône étroite de style miniature en relief, avec carrosserie qui reprend `route_color` de la ligne. Les véhicules ne sont plus dessinés dans une source GeoJSON réécrite en continu.
- **Marqueurs cartographiques natifs** : chaque bus est un marqueur MapLibre géographique. Il reste ancré à ses coordonnées lorsque l'on zoome, dézoome ou déplace la carte.
- **Animation fluide** : la simulation conserve les millisecondes. Elle calcule le déplacement à chaque image (`requestAnimationFrame`) au lieu de ne changer de position qu'une fois par seconde.
- **Temps de parcours exacts** : entre deux arrêts, la position est interpolée selon l'intervalle `départ de A → arrivée à B` issu de `stop_times.txt`. Exemple : départ à 14:52, arrivée à 14:54 = deux minutes de trajet.
- **Arrêts seulement aux arrêts GTFS** : le bus s'immobilise uniquement pendant l'intervalle entre l'heure d'arrivée et l'heure de départ publié pour un arrêt. Si arrivée et départ sont identiques, il passe par le point d'arrêt à l'heure prévue sans pause artificielle.
- **Retards par arrêt** : les prédictions GTFS-RT d'arrivée et de départ sont prises en compte séparément. Les arrêts sans prédiction sont interpolés entre les retards reçus, plutôt que d'appliquer brutalement une seule valeur à tout le trajet.
- **GPS sans téléportation** : les coordonnées réelles sont projetées sur la forme du trajet, les points trop éloignés sont rejetés, et le dernier ancrage valide reste utilisé pendant les interruptions temporaires du flux. Les corrections sont fondues progressivement.
- **Actualisations douces** : lorsque les nouvelles informations modifient une position, la carte effectue une transition plutôt qu'un saut instantané.
- **Fiche de course améliorée** : cliquer sur un bus affiche les arrêts exacts de son `trip_id`, les horaires prévus et recalculés, les arrêts passés / actuel / suivants et la progression sur le segment en cours. La fiche est rafraîchie avec les données temps réel sans perdre sa position de défilement.

## Sources

- GTFS statique : `https://www.data.gouv.fr/api/1/datasets/r/8d4c3e5c-1702-4649-b47a-b16c6016dcc6`
- GTFS-Realtime : `https://gtfs.bus-tracker.fr/gtfs-rt/chartres`
- Réseau : `https://transport.data.gouv.fr/datasets/reseau-filibus`
- Fond cartographique : OpenFreeMap / OpenStreetMap.

Le flux temps réel amont peut être actualisé de manière variable. Le navigateur interroge le proxy toutes les 45 secondes ; le mouvement basé sur les horaires continue entre deux actualisations.

## Prérequis

- Node.js 20 ou plus récent
- npm

## Lancer sous Windows / PowerShell

1. Décompresser l'archive et ouvrir le dossier dans VS Code.
2. Dans un premier terminal :

```powershell
npm.cmd install
npm.cmd run worker:dev
```

3. Dans un deuxième terminal, dans le même dossier :

```powershell
npm.cmd run dev
```

4. Ouvrir l'adresse locale affichée par Vite, généralement `http://localhost:5173`.

Le proxy Wrangler expose `/api/gtfs` et `/api/realtime` sur `http://127.0.0.1:8787`. Vite relaie automatiquement les requêtes `/api` vers ce proxy.

## Tests automatisés

```powershell
npm.cmd test
```

Les tests couvrent les durées exactes entre arrêts, les immobilisations prévues, les retards, la continuité des positions échantillonnées à 60 Hz, le fondu des corrections GPS, la comparaison des caps et le choix d’orientation des formes de trajet.

## Compilation

```powershell
npm.cmd run build
```

Le dossier `dist` contient le site statique. Le proxy doit être déployé séparément sur Cloudflare Workers :

```powershell
npm.cmd run worker:deploy
```

## Mode aperçu

Si le GTFS statique est inaccessible, la page affiche quelques lignes fictives pour tester l'interface et le mouvement. Le bandeau « APERÇU » reste visible. Ces bus de démonstration ne représentent pas le service réel.

## Limites

- Le rendu du véhicule est un pictogramme vectoriel à effet de relief, peint dans un canvas haute résolution ; ce ne sont pas encore des modèles 3D WebGL.

- Les positions sans GPS restent des estimations fondées sur les horaires et les retards disponibles. Elles ne prédisent pas les embouteillages lorsque le flux ne les signale pas.
- Le déplacement visuel suit le tracé GTFS entre les points d'arrêt ; il ne reproduit pas les variations de vitesse physiques du bus dans chaque virage.
- Le flux GTFS-Realtime peut ne pas fournir une position pour chaque véhicule à chaque instant.
- Les marqueurs sont des pictogrammes SVG miniatures avec ombrage, et non des modèles 3D interactifs.
- Le fond cartographique et les données de transport dépendent de services externes et de leur disponibilité.

Les positions estimées sont distinguées des positions GPS réelles dans l'interface.
