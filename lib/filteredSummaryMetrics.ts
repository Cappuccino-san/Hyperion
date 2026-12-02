import type { ComputedStrikeRow, ExpirationColumnSpec } from "@/lib/optionsExposure";
import {
  type GammaLevels,
  type KingNodeMetrics,
  type NetMetrics,
  type TickerPreset,
  buildKingNodeMetrics,
  calculateKingStrength,
  getFridayEtShort,
  getTodayEtShort,
} from "@/lib/tickerPresets";

export function computeFilteredSummaryMetrics(params: {
  expirationFilter: string;
  preset: TickerPreset;
  expirations: ExpirationColumnSpec[];
  strikes: ComputedStrikeRow[];
  allExpNetMetrics: NetMetrics;
  allExpKingNode: KingNodeMetrics;
  allExpGammaLevels?: GammaLevels;
  gammaLevelsByFilter?: Record<string, GammaLevels> | null;
  spotPrice?: number;
}): { netMetrics: NetMetrics; kingNode: KingNodeMetrics; gammaLevels: GammaLevels } {
  const {
    expirationFilter,
    preset,
    expirations,
    strikes,
    allExpNetMetrics,
    allExpKingNode,
    allExpGammaLevels,
    gammaLevelsByFilter,
  } = params;

  if (expirations.length > 0 && strikes.length > 0) {
    // 1. Determine 0DTE / Next-Exp columns and presence
    const zeroDteCols = expirations.filter(
      (c) => c.filterGroup === "0DTE" || c.tag === "0DTE"
    );
    const hasZeroDte = expirations.some((c) => c.tag === "0DTE");
    const zeroDteColsToUse =
      zeroDteCols.length > 0 ? zeroDteCols : expirations.slice(0, 1);
    const zeroDteDate =
      zeroDteColsToUse[0]?.dateLabel ?? allExpKingNode.zeroDteDate ?? getTodayEtShort();

    // 2. Determine Week columns using TerraShade's exact inThisWeek (nearest exp through Friday of that week)
    const weekCols = expirations.filter((c) =>
      c.inThisWeek !== undefined
        ? c.inThisWeek
        : c.dteDays !== undefined
          ? c.dteDays >= 0 && c.dteDays <= 7
          : c.filterGroup === "0DTE" || c.filterGroup === "THIS_WEEK"
    );
    const weekColsToUse =
      weekCols.length > 0
        ? weekCols
        : expirations.slice(0, Math.min(5, expirations.length));

    // 3. Find 0DTE King, Week King, and All-Exp King directly from strikes
    let best0DteStrike = allExpKingNode.zeroDteKing ?? preset.kingPreset.zeroDteKing;
    let max0DteGamma = -1;

    let bestWeekStrike = allExpKingNode.weeklyKing ?? preset.kingPreset.weeklyKing;
    let maxWeekGamma = -1;
    let bestWeekPeakDate = weekColsToUse[0]?.dateLabel ?? zeroDteDate;

    const allRowBuckets: { strike: number; absGamma: number }[] = [];

    for (const row of strikes) {
      let rowAllSum = 0;
      for (const col of expirations) {
        rowAllSum += row.gex[col.id] ?? 0;
      }
      allRowBuckets.push({
        strike: row.strike,
        absGamma: Math.abs(rowAllSum),
      });

      let row0DteSum = 0;
      for (const col of zeroDteColsToUse) {
        row0DteSum += row.gex[col.id] ?? 0;
      }
      if (Math.abs(row0DteSum) > max0DteGamma) {
        max0DteGamma = Math.abs(row0DteSum);
        best0DteStrike = row.strike;
      }

      let rowWeekSum = 0;
      let rowPeakAbs = -1;
      let rowPeakDate = weekColsToUse[0]?.dateLabel ?? zeroDteDate;

      for (const col of weekColsToUse) {
        const g = row.gex[col.id] ?? 0;
        rowWeekSum += g;
        if (Math.abs(g) > rowPeakAbs) {
          rowPeakAbs = Math.abs(g);
          rowPeakDate = col.dateLabel;
        }
      }

      if (Math.abs(rowWeekSum) > maxWeekGamma) {
        maxWeekGamma = Math.abs(rowWeekSum);
        bestWeekStrike = row.strike;
        bestWeekPeakDate = rowPeakDate;
      }
    }

    allRowBuckets.sort((a, b) => b.absGamma - a.absGamma);
    const bestAll = allRowBuckets[0] ?? {
      strike: allExpKingNode.allExpKing,
      absGamma: allExpKingNode.kingValue,
    };
    const secondAll = allRowBuckets[1] ?? {
      strike: allExpKingNode.secondLargestStrike,
      absGamma: bestAll.absGamma * 0.6,
    };
    const totalAllGamma = allRowBuckets.reduce(
      (acc, item) => acc + item.absGamma,
      0
    );
    const allKingStrength = calculateKingStrength(
      bestAll.absGamma,
      secondAll.absGamma,
      Math.max(bestAll.absGamma, totalAllGamma)
    );
    const allIsContested =
      bestAll.absGamma >= 1 && secondAll.absGamma >= bestAll.absGamma * 0.9;

    const weeklyDate = bestWeekPeakDate;

    if (expirationFilter === "ALL") {
      return {
        netMetrics: { ...allExpNetMetrics },
        kingNode: {
          ...allExpKingNode,
          allExpKing: bestAll.strike,
          filteredKing: bestAll.strike,
          filteredLabel: "All-exp King",
          zeroDteKing: best0DteStrike,
          zeroDteDate,
          hasZeroDte,
          weeklyKing: bestWeekStrike,
          weeklyDate,
          kingValue: Number(bestAll.absGamma.toFixed(1)),
          secondLargestStrike: secondAll.strike,
          secondLargestValue: Number(secondAll.absGamma.toFixed(1)),
          totalBoardGamma: Number(totalAllGamma.toFixed(1)),
          kingStrength: allKingStrength,
          isContested: allIsContested,
        },
        gammaLevels: allExpGammaLevels ?? preset.gammaLevels,
      };
    }

    let matchingCols: ExpirationColumnSpec[] = [];
    if (expirationFilter === "0DTE") {
      matchingCols = zeroDteColsToUse.slice(0, 1);
    } else if (expirationFilter === "THIS_WEEK") {
      matchingCols = weekColsToUse;
    } else if (expirationFilter === "OPEX") {
      matchingCols = expirations.filter((c) => c.filterGroup === "OPEX");
    } else {
      // Specific date selected from Date ▾ dropdown (e.g. "10-19", "10-23", or ISO date)
      matchingCols = expirations.filter(
        (c) =>
          c.dateLabel === expirationFilter ||
          c.id === expirationFilter ||
          c.isoDate === expirationFilter
      );
    }

    if (matchingCols.length === 0) {
      matchingCols = expirations;
    }

    let sumGexM = 0;
    let sumVexM = 0;
    let sumDexM = 0;
    let sumCharmM = 0;

    interface StrikeGammaBucket {
      strike: number;
      absGamma: number;
      peakDateLabel: string;
    }

    const rowBuckets: StrikeGammaBucket[] = [];

    for (const row of strikes) {
      let rowGexSum = 0;
      let peakColAbs = -1;
      let peakDateLabel = matchingCols[0]?.dateLabel ?? getTodayEtShort();

      for (const col of matchingCols) {
        const gVal = row.gex[col.id] ?? 0;
        const vVal = row.vex[col.id] ?? 0;
        const dVal = row.dex?.[col.id] ?? 0;
        const cVal = row.charm?.[col.id] ?? 0;
        sumGexM += gVal;
        sumVexM += vVal;
        sumDexM += dVal;
        sumCharmM += cVal;
        rowGexSum += gVal;

        if (Math.abs(gVal) > peakColAbs) {
          peakColAbs = Math.abs(gVal);
          peakDateLabel = col.dateLabel;
        }
      }

      rowBuckets.push({
        strike: row.strike,
        absGamma: Math.abs(rowGexSum),
        peakDateLabel,
      });
    }

    rowBuckets.sort((a, b) => b.absGamma - a.absGamma);
    const best = rowBuckets[0] ?? {
      strike: allExpKingNode.allExpKing,
      absGamma: allExpKingNode.kingValue,
      peakDateLabel: matchingCols[0]?.dateLabel ?? getTodayEtShort(),
    };
    const second = rowBuckets[1] ?? {
      strike: allExpKingNode.secondLargestStrike,
      absGamma: best.absGamma * 0.6,
      peakDateLabel: best.peakDateLabel,
    };
    const totalFilteredGamma = rowBuckets.reduce(
      (acc, item) => acc + item.absGamma,
      0
    );

    const kingStrength = calculateKingStrength(
      best.absGamma,
      second.absGamma,
      Math.max(best.absGamma, totalFilteredGamma)
    );
    const isContested =
      best.absGamma >= 1 && second.absGamma >= best.absGamma * 0.9;

    const prefix =
      expirationFilter === "0DTE"
        ? hasZeroDte
          ? "0DTE King"
          : "Next exp King"
        : expirationFilter === "THIS_WEEK"
          ? "Week King"
          : expirationFilter === "OPEX"
            ? "OPEX King"
            : `${best.peakDateLabel} King`;

    const spot = params.spotPrice && params.spotPrice > 0 ? params.spotPrice : preset.spotPrice;

    // Resolve precomputed gamma levels for the active filter if present
    let filteredGammaLevels: GammaLevels | null = null;
    const byFilter = gammaLevelsByFilter ?? preset.gammaLevelsByFilter;
    if (byFilter) {
      if (expirationFilter === "THIS_WEEK" && byFilter.THIS_WEEK) {
        filteredGammaLevels = byFilter.THIS_WEEK;
      } else if (expirationFilter === "0DTE" && byFilter["0DTE"]) {
        filteredGammaLevels = byFilter["0DTE"];
      } else if (expirationFilter === "OPEX" && byFilter.OPEX) {
        filteredGammaLevels = byFilter.OPEX;
      } else if (byFilter[expirationFilter]) {
        filteredGammaLevels = byFilter[expirationFilter];
      }
    }

    if (!filteredGammaLevels) {
      let cw = spot;
      let maxCall = 0;
      let pw = spot;
      let maxPut = 0;

      for (const row of strikes) {
        let callSum = 0;
        let putSum = 0;
        for (const col of matchingCols) {
          callSum += row.callGex?.[col.id] ?? (row.gex[col.id] > 0 ? row.gex[col.id] : 0);
          putSum += row.putGex?.[col.id] ?? (row.gex[col.id] < 0 ? Math.abs(row.gex[col.id]) : 0);
        }
        if (row.strike >= spot && callSum > maxCall) {
          maxCall = callSum;
          cw = row.strike;
        }
        if (row.strike <= spot && putSum > maxPut) {
          maxPut = putSum;
          pw = row.strike;
        }
      }

      // Zero gamma interpolation
      const sortedStrikes = [...strikes].sort((a, b) => a.strike - b.strike);
      let zg = spot;
      let minDiff = Infinity;
      for (let i = 0; i < sortedStrikes.length - 1; i++) {
        const r1 = sortedStrikes[i];
        const r2 = sortedStrikes[i + 1];
        let net1 = 0;
        let net2 = 0;
        for (const col of matchingCols) {
          net1 += r1.gex[col.id] ?? 0;
          net2 += r2.gex[col.id] ?? 0;
        }
        if ((net1 < 0 && net2 >= 0) || (net1 >= 0 && net2 < 0)) {
          const denom = net2 - net1;
          const cross =
            Math.abs(denom) > 1e-12
              ? r1.strike - net1 * ((r2.strike - r1.strike) / denom)
              : (r1.strike + r2.strike) / 2;
          const diff = Math.abs(cross - spot);
          if (diff < minDiff) {
            minDiff = diff;
            zg = Number(cross.toFixed(1));
          }
        }
      }

      filteredGammaLevels = {
        callWall: cw,
        callWallGex: Number(Math.max(0, maxCall).toFixed(2)),
        putWall: pw,
        putWallGex: Number((-Math.max(0, maxPut)).toFixed(2)),
        zeroGamma: zg,
        hasZeroGammaFlip: minDiff < Infinity,
      };
    }

    return {
      netMetrics: {
        netGex: Number((sumGexM / 1000).toFixed(2)),
        netVex: Number(sumVexM.toFixed(1)),
        netDex: Number(sumDexM.toFixed(1)),
        netCharm: Number(sumCharmM.toFixed(1)),
      },
      kingNode: {
        allExpKing: bestAll.strike,
        filteredKing: best.strike,
        filteredLabel: `${prefix} (${best.peakDateLabel})`,
        zeroDteKing: best0DteStrike,
        zeroDteDate,
        hasZeroDte,
        weeklyKing: bestWeekStrike,
        weeklyDate,
        kingValue: Number(best.absGamma.toFixed(1)),
        secondLargestStrike: second.strike,
        secondLargestValue: Number(second.absGamma.toFixed(1)),
        totalBoardGamma: Number(totalFilteredGamma.toFixed(1)),
        kingStrength,
        isContested,
      },
      gammaLevels: filteredGammaLevels,
    };
  }

  // Fallback calculation when strikes are not yet hydrated
  const scaleFactor =
    expirationFilter === "ALL"
      ? 1
      : expirationFilter === "0DTE"
        ? 0.38
        : 0.68;

  const fallbackLevels =
    (expirationFilter === "ALL"
      ? allExpGammaLevels
      : gammaLevelsByFilter?.[expirationFilter] ??
        preset.gammaLevelsByFilter?.[expirationFilter]) ??
    preset.gammaLevels;

  return {
    netMetrics: {
      netGex: Number((allExpNetMetrics.netGex * scaleFactor).toFixed(2)),
      netVex: Number((allExpNetMetrics.netVex * scaleFactor).toFixed(1)),
      netDex: Number(((allExpNetMetrics.netDex ?? 0) * scaleFactor).toFixed(1)),
      netCharm: Number(((allExpNetMetrics.netCharm ?? 0) * scaleFactor).toFixed(1)),
    },
    kingNode: buildKingNodeMetrics(
      preset,
      expirationFilter,
      allExpKingNode.allExpKing,
      Number((allExpKingNode.kingValue * scaleFactor).toFixed(1)),
      Number((allExpKingNode.secondLargestValue * scaleFactor).toFixed(1)),
      Number((allExpKingNode.totalBoardGamma * scaleFactor).toFixed(1)),
      allExpKingNode.zeroDteKing,
      allExpKingNode.weeklyKing,
      {
        zeroDteDate: allExpKingNode.zeroDteDate,
        weeklyDate: allExpKingNode.weeklyDate,
        hasZeroDte: allExpKingNode.hasZeroDte,
      }
    ),
    gammaLevels: fallbackLevels,
  };
}
