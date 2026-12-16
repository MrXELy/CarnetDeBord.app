---
paths: ["src/lib/fuel.ts", "src/components/StepDetails.tsx", "src/lib/fuel.test.ts", "src/components/stats/FuelSection.tsx"]
---

# Gasoil et consommation

- Interrupteur « Plein complet » sur l'étape carburant (colonne `full_tank`, migration 005), réglé d'office selon la station. Plein noté dans une ville de station Doumen (`DOUMEN_CITIES`) : Doumen choisi d'office si aucune station ne l'est encore.
- Conso calculée d'un plein complet au suivant par tracteur, compléments compris ; `fuelReport` donne pour une période le gasoil acheté et le gasoil consommé (km × conso de l'intervalle, ou conso habituelle des 4 derniers pleins si pas encore de plein). Affichée sur la carte du plein et dans les Options.
- **Choix** : jamais litres ÷ km d'une même semaine (compléments de 200-300 L, semaines sans plein). **Doumen = toujours plein complet**, AS24 et DKV = compléments (modifiable à la saisie ; anciennes étapes sans `full_tank` déduites de la station). Intervalle écarté si km ou litres manquants ou conso hors 15–50 L/100.
- Plaques comparées sans tirets ni espaces (`plateKey`), partout (km, conso, alerte de km).
- **Fiche d'une étape carburant** (« B · Frise » choisie sur maquettes le 16/12/2026, canevas https://claude.ai/artifact/Pp1BQNBcFAGxLjEoupELeS) : grande tuile ambre avec gasoil et conso du plein (ou, pour un complément, km depuis le dernier plein), dessous heure, station, plein/complément, AdBlue et écart avec la conso habituelle (« 1,5 L/100 de moins que d’habitude (28,0) », 4 pleins d'avant, jamais lui-même) ou la raison si la conso n'est pas calculée ; puis la **frise** des passages à la pompe du même tracteur depuis le dernier plein complet (`sinceLastFull`), **la plus récente en haut** (cette étape, puis jusqu'au plein), km entre deux, total km · litres et conso. La frise remplace la tuile du lieu (ville sur sa dernière ligne). Pas de plein avant : fiche habituelle.
- **Courbe des Statistiques** (`RateChart`) : échelle de temps réelle, un palier par intervalle du plein de départ au plein d'arrivée (au moins 3 px), point au plein d'arrivée.

## Changement de camion

Un intervalle entre deux pleins pendant lequel j'ai quitté le tracteur est écarté (« camion changé entre les deux pleins ») : un autre chauffeur a pu rouler avec. **Sauf** si le km en le quittant et en le retrouvant sont connus et à 5 km près (`HANDOVER_TOLERANCE_KM`, déplacement sur le parc). L'absence se voit à toute étape sur un autre tracteur, pas seulement aux étapes « Changement de camion » (oubliées parfois : journée commencée directement sur l'autre camion). Km manquant au départ ou au retour : écarté. Les km de la période comptent les deux relevés d'un changement de camion.
