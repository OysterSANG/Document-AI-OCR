sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageToast"
], function (Controller, JSONModel, MessageToast) {
  "use strict";

  return Controller.extend("docai.controller.Compare", {

    onInit: function () {
      var oRouter = this.getOwnerComponent().getRouter();
      oRouter.getRoute("compare").attachPatternMatched(this._onRouteMatched, this);

      this._compareData = new JSONModel({
        vendors: [],
        comparisonRows: [],
        filteredRows: [],
        categories: [],
        sessionId: null,
        chatInput: "",
        selectedCategory: "all",
        filterKey: "all",
        userPrompt: "",
        aiLoading: false,
        aiHtml: ""
      });
      this.getView().setModel(this._compareData, "cmp");
    },

    _onRouteMatched: function () {
      this._buildComparison();
    },

    onNavBack: function () {
      this.getOwnerComponent().getRouter().navTo("main");
    },

    // ── Build the full comparison ────────────────────────────────────────────
    _buildComparison: function () {
      var compareModel = this.getOwnerComponent().getModel("compareModel");
      var vendors = compareModel.getProperty("/vendors") || [];

      if (vendors.length === 0) {
        MessageToast.show("沒有廠商數據可比較");
        this.onNavBack();
        return;
      }

      this._compareData.setProperty("/vendors", vendors);

      // Build item union and comparison rows
      var rows = this._buildComparisonRows(vendors);
      this._compareData.setProperty("/comparisonRows", rows);
      this._compareData.setProperty("/filteredRows", rows);

      // Render UI
      this._renderVendorCards(vendors, rows);
      this._renderComparisonTable(vendors, rows);
    },

    // ── Build comparison rows by matching Product_Name + Specification ────────
    _buildComparisonRows: function (vendors) {
      var itemMap = {}; // key → { product, spec, dimension, unit, standardName, vendors: { vendorName: { price, qty, amount } } }
      var keyOrder = [];

      vendors.forEach(function (vendor) {
        (vendor.items || []).forEach(function (item) {
          var product = (item.Product_Name || "").trim();
          var spec = (item.Specification || "").trim();
          var stdName = (item.standardName || "").trim();
          if (!product) return;

          // Use standardName as key if available, otherwise Product_Name|Spec
          var key = stdName ? stdName : (product + "|" + spec);
          if (!itemMap[key]) {
            itemMap[key] = {
              product: stdName || product,
              spec: spec,   // keep original spec clean
              dimension: (item.Dimension || "").trim(),
              unit: (item.Unit || "").trim(),
              standardName: stdName,
              vendors: {}
            };
            keyOrder.push(key);
          }

          // If same vendor has multiple entries for same key, accumulate
          if (!itemMap[key].vendors[vendor.name]) {
            itemMap[key].vendors[vendor.name] = {
              itemNo: item.ItemNumber || item["Item_No."] || item.WorkItem_No || "",
              unitPrice: item.Unit_Price || 0,
              qty: item.Qty || 0,
              amount: item.Amount || 0
            };
          } else {
            // Accumulate quantities and amounts
            itemMap[key].vendors[vendor.name].qty += (item.Qty || 0);
            itemMap[key].vendors[vendor.name].amount += (item.Amount || 0);
          }

          // Fill in dimension/unit if missing
          if (!itemMap[key].dimension && item.Dimension) {
            itemMap[key].dimension = item.Dimension.trim();
          }
          if (!itemMap[key].unit && item.Unit) {
            itemMap[key].unit = item.Unit.trim();
          }
        });
      });

      // Convert to array and find min prices
      var vendorNames = vendors.map(function (v) { return v.name; });
      var rows = keyOrder.map(function (key, idx) {
        var entry = itemMap[key];
        var row = {
          idx: idx + 1,
          product: entry.product,
          spec: entry.spec,
          dimension: entry.dimension,
          unit: entry.unit,
          vendorCount: 0,
          prices: {} // vendorName → { unitPrice, qty, amount, isLowest }
        };

        var minPrice = Infinity;
        var hasPrices = false;

        vendorNames.forEach(function (vName) {
          if (entry.vendors[vName]) {
            row.vendorCount++;
            var vData = entry.vendors[vName];
            row.prices[vName] = {
              itemNo: vData.itemNo || "",
              unitPrice: vData.unitPrice,
              qty: vData.qty,
              amount: vData.amount,
              isLowest: false
            };
            if (vData.unitPrice > 0 && vData.unitPrice < minPrice) {
              minPrice = vData.unitPrice;
              hasPrices = true;
            }
          } else {
            row.prices[vName] = null; // vendor did not quote this item
          }
        });

        // Mark lowest price only when 2+ vendors have prices for this item
        var vendorsWithPrice = vendorNames.filter(function (vn) {
          return row.prices[vn] && row.prices[vn].unitPrice > 0;
        }).length;
        if (hasPrices && vendorsWithPrice >= 2) {
          vendorNames.forEach(function (vName) {
            if (row.prices[vName] && row.prices[vName].unitPrice === minPrice) {
              row.prices[vName].isLowest = true;
            }
          });
        }

        return row;
      });

      return rows;
    },

    // ── Container helpers (HBox/VBox use addItem, VerticalLayout uses addContent)
    _clearContainer: function (c) {
      try { if (c.removeAllItems) c.removeAllItems(); else if (c.removeAllContent) c.removeAllContent(); } catch(e) {}
    },
    _addToContainer: function (c, item) {
      try { if (c.addItem) c.addItem(item); else if (c.addContent) c.addContent(item); } catch(e) { console.error("addToContainer error:", e); }
    },

    // ── Render vendor summary cards ──────────────────────────────────────────
    _renderVendorCards: function (vendors, rows) {
      var that = this;
      var container = this.byId("vendorCardsContainer");
      this._clearContainer(container);

      // Find the vendor with lowest total
      var minTotal = Infinity;
      vendors.forEach(function (v) {
        if (v.totalAmount > 0 && v.totalAmount < minTotal) {
          minTotal = v.totalAmount;
        }
      });

      // Count how many items each vendor has the lowest price
      var lowestCounts = {};
      vendors.forEach(function (v) { lowestCounts[v.name] = 0; });
      rows.forEach(function (row) {
        vendors.forEach(function (v) {
          if (row.prices[v.name] && row.prices[v.name].isLowest) {
            lowestCounts[v.name]++;
          }
        });
      });

      var totalRows = rows.length;

      vendors.forEach(function (vendor) {
        var isLowestTotal = vendor.totalAmount > 0 && vendor.totalAmount === minTotal;

        // Coverage: how many rows this vendor has a price for
        var coveredCount = rows.filter(function (r) {
          return r.prices[vendor.name] !== null && r.prices[vendor.name] !== undefined;
        }).length;
        var coveragePct = totalRows > 0 ? Math.round(coveredCount / totalRows * 100) : 0;
        var missingCount = totalRows - coveredCount;
        var coverageState = coveragePct >= 90 ? "Success" : coveragePct >= 70 ? "Warning" : "Error";

        // Card-like container
        var oPanel = new sap.m.Panel({
          backgroundDesign: "Solid",
          content: [
            new sap.m.ObjectHeader({
              title: vendor.name,
              number: vendor.totalAmount > 0 ? vendor.totalAmount.toLocaleString() : "N/A",
              numberUnit: "TWD",
              numberState: isLowestTotal ? "Success" : "None",
              attributes: [
                new sap.m.ObjectAttribute({ text: vendor.itemCount + " 品項" }),
                new sap.m.ObjectAttribute({ text: "來源: " + (vendor.source === "excel" ? "Excel" : "PDF") }),
                new sap.m.ObjectAttribute({ text: "最低價品項: " + lowestCounts[vendor.name] + " 個" })
              ],
              statuses: isLowestTotal ? [new sap.m.ObjectStatus({ text: "最低總價", state: "Success" })] : []
            })
          ]
        });

        that._addToContainer(container, oPanel);
      });
    },

    // ── Render the comparison table ──────────────────────────────────────────
    _renderComparisonTable: function (vendors, rows) {
      var container = this.byId("comparisonTableContainer");
      this._clearContainer(container);

      if (rows.length === 0) {
        this._addToContainer(container, new sap.m.Text({ text: "無品項數據可比較" }));
        return;
      }

      var vendorNames = vendors.map(function (v) { return v.name; });

      // Store rows in model for table binding
      this._compareData.setProperty("/filteredRows", rows);

      var oTable = new sap.m.Table({
        growing: true,
        growingThreshold: 50,
        fixedLayout: false,
        backgroundDesign: "Transparent",
        alternateRowColors: true
      });

      // Fixed columns
      oTable.addColumn(new sap.m.Column({ width: "3rem", header: new sap.m.Text({ text: "#" }) }));
      oTable.addColumn(new sap.m.Column({ width: "12rem", header: new sap.m.Text({ text: "品名" }) }));
      oTable.addColumn(new sap.m.Column({ width: "8rem", header: new sap.m.Text({ text: "規格" }) }));
      oTable.addColumn(new sap.m.Column({ width: "5rem", header: new sap.m.Text({ text: "單位" }) }));

      // One column per vendor
      vendorNames.forEach(function (vName) {
        oTable.addColumn(new sap.m.Column({
          width: "8rem",
          hAlign: "End",
          header: new sap.m.Text({ text: vName + "\n單價" })
        }));
      });

      // Build items
      oTable.bindItems({
        path: "cmp>/filteredRows",
        template: this._buildTableRow(vendorNames)
      });

      this._addToContainer(container, oTable);
    },

    _buildTableRow: function (vendorNames) {
      var cells = [
        new sap.m.Text({ text: "{cmp>idx}" }),
        new sap.m.Text({ text: "{cmp>product}", wrapping: true }),
        new sap.m.Text({ text: "{cmp>spec}", wrapping: true }),
        new sap.m.Text({ text: "{cmp>unit}" })
      ];

      // Item number cells removed from comparison table

      vendorNames.forEach(function (vName) {
        cells.push(new sap.m.ObjectNumber({
          number: {
            path: "cmp>prices/" + vName + "/unitPrice",
            formatter: function (val) {
              if (val === undefined || val === null) return "—";
              if (val === 0) return "—";
              return val.toLocaleString();
            }
          },
          state: {
            path: "cmp>prices/" + vName + "/isLowest",
            formatter: function (isLowest) {
              return isLowest ? "Success" : "None";
            }
          },
          unit: {
            path: "cmp>prices/" + vName,
            formatter: function (data) {
              if (!data) return "";
              return data.isLowest ? "\u2605" : "";
            }
          }
        }));
      });

      return new sap.m.ColumnListItem({ cells: cells });
    },

    // ── Filter ──────────────────────────────────────────────────────────────
    onFilterChange: function (oEvent) {
      var key = oEvent.getParameter("selectedItem").getKey();
      var allRows = this._compareData.getProperty("/comparisonRows") || [];
      var catKey = this._compareData.getProperty("/selectedCategory") || "all";
      var filtered = this._applyFilters(allRows, key, catKey);
      this._compareData.setProperty("/filterKey", key);
      this._compareData.setProperty("/filteredRows", filtered);
      this._renderComparisonTable(this._compareData.getProperty("/vendors"), filtered);
    },

    onCategoryFilter: function (oEvent) {
      var catKey = oEvent.getParameter("selectedItem").getKey();
      var allRows = this._compareData.getProperty("/comparisonRows") || [];
      var filterKey = this._compareData.getProperty("/filterKey") || "all";
      var filtered = this._applyFilters(allRows, filterKey, catKey);
      this._compareData.setProperty("/selectedCategory", catKey);
      this._compareData.setProperty("/filteredRows", filtered);
      this._renderComparisonTable(this._compareData.getProperty("/vendors"), filtered);
    },

    _applyFilters: function (allRows, filterKey, catKey) {
      var filtered = allRows;
      if (filterKey === "matched") filtered = filtered.filter(function (r) { return r.vendorCount >= 2; });
      else if (filterKey === "unique") filtered = filtered.filter(function (r) { return r.vendorCount === 1; });
      if (catKey && catKey !== "all") {
        if (catKey.startsWith("major:")) {
          var majorName = catKey.substring(6);
          filtered = filtered.filter(function (r) { return r.majorCategory === majorName; });
        } else {
          filtered = filtered.filter(function (r) { return r.category === catKey; });
        }
      }
      return filtered;
    },

    // ── AI Categorize ────────────────────────────────────────────────────────
    onCategorize: function () {
      var that = this;
      var rows = this._compareData.getProperty("/comparisonRows") || [];
      if (rows.length === 0) { sap.m.MessageToast.show("無數據"); return; }

      this._compareData.setProperty("/aiLoading", true);
      sap.m.MessageToast.show("AI 正在分類品項…");

      fetch("/api/ai-categorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows: rows })
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          that._compareData.setProperty("/aiLoading", false);
          if (data.error) throw new Error(data.error);

          var categories = data.categories || [];
          // Apply category to each row
          // Apply category and majorCategory to each row
          var rowByIdx = {};
          rows.forEach(function (r) { rowByIdx[r.idx] = r; });
          categories.forEach(function (cat) {
            (cat.rowIndices || []).forEach(function (idx) {
              if (rowByIdx[idx]) {
                rowByIdx[idx].category = cat.name;
                rowByIdx[idx].majorCategory = cat.majorCategory || "";
              }
            });
          });

          // Update rows in model
          that._compareData.setProperty("/comparisonRows", rows);
          that._compareData.setProperty("/filteredRows", rows);

          // Build dropdown: major categories + subcategories
          var catSelect = that.byId("categorySelect");
          if (catSelect) {
            catSelect.removeAllItems();
            var core = sap.ui.core;
            catSelect.addItem(new core.Item({ key: "all", text: "全部類別" }));
            var majors = {};
            categories.forEach(function (cat) {
              var maj = cat.majorCategory || "其他";
              if (!majors[maj]) majors[maj] = [];
              majors[maj].push(cat);
            });
            // Major categories first (selectable)
            Object.keys(majors).forEach(function (maj) {
              var totalInMaj = majors[maj].reduce(function (s, c) { return s + (c.rowIndices || []).length; }, 0);
              catSelect.addItem(new core.Item({ key: "major:" + maj, text: maj + " (" + totalInMaj + ")" }));
              // Subcategories indented
              majors[maj].forEach(function (cat) {
                var subName = cat.name.replace(/^.+>\s*/, "");
                catSelect.addItem(new core.Item({ key: cat.name, text: "  └ " + subName + " (" + (cat.rowIndices || []).length + ")" }));
              });
            });
          }
          that._compareData.setProperty("/categories", categories);

          // Rebuild table grouped by category
          var vendors = that._compareData.getProperty("/vendors") || [];
          that._renderCategorizedTable(vendors, rows, categories);
          // Update vendor cards with coverage after categorization
          that._updateVendorCardsCoverage(vendors, rows);
          sap.m.MessageToast.show("分類完成：" + categories.length + " 個類別");
        })
        .catch(function (err) {
          that._compareData.setProperty("/aiLoading", false);
          sap.m.MessageBox.error("分類失敗:\n" + err.message);
        });
    },

    // ── Render table grouped by category ─────────────────────────────────────
    // Update vendor cards with coverage info after AI categorize
    _updateVendorCardsCoverage: function (vendors, rows) {
      var container = this.byId("vendorCardsContainer");
      var panels = container.getItems ? container.getItems() : container.getContent();

      // Group rows by majorCategory → subcategory
      var majorGroups = {};
      rows.forEach(function (r) {
        if (r.majorCategory) {
          var maj = r.majorCategory;
          var sub = r.category || "其他";
          if (!majorGroups[maj]) majorGroups[maj] = {};
          if (!majorGroups[maj][sub]) majorGroups[maj][sub] = [];
          majorGroups[maj][sub].push(r);
        }
      });
      var majors = Object.keys(majorGroups);

      vendors.forEach(function (vendor, i) {
        var panel = panels[i];
        if (!panel) return;
        var header = panel.getContent ? panel.getContent()[0] : null;
        if (!header || !header.destroyStatuses) return;
        header.destroyStatuses();

        if (majors.length === 0) {
          // Fallback: overall coverage
          var total = rows.length;
          var covered = rows.filter(function (r) { return r.prices[vendor.name] != null; }).length;
          var pct = total > 0 ? Math.round(covered / total * 100) : 0;
          header.addStatus(new sap.m.ObjectStatus({ text: "覆蓋率 " + pct + "%", state: pct >= 90 ? "Success" : pct >= 60 ? "Warning" : "Error" }));
          return;
        }

        var majorCounts = {};
        majors.forEach(function (maj) {
          majorCounts[maj] = Object.values(majorGroups[maj]).reduce(function (sum, subRows) {
            return sum + subRows.filter(function (r) { return r.prices[vendor.name] != null; }).length;
          }, 0);
        });
        var primaryMaj = majors.reduce(function (a, b) { return majorCounts[a] >= majorCounts[b] ? a : b; }, majors[0]);

        // Subcategory coverage: how many subcats in primary major does this vendor have items in / total subcats
        var allSubcats = Object.keys(majorGroups[primaryMaj]);
        var coveredSubcats = allSubcats.filter(function (sub) {
          return majorGroups[primaryMaj][sub].some(function (r) { return r.prices[vendor.name] != null; });
        }).length;
        var pct = allSubcats.length > 0 ? Math.round(coveredSubcats / allSubcats.length * 100) : 0;
        var state = pct >= 90 ? "Success" : pct >= 60 ? "Warning" : "Error";
        var majLabel = primaryMaj.replace(/裝修類$|類$/, "");
        header.addStatus(new sap.m.ObjectStatus({ text: majLabel + " " + coveredSubcats + "/" + allSubcats.length, state: state }));
      });
    },

    _renderCategorizedTable: function (vendors, rows, categories) {
      var that = this;
      var container = this.byId("comparisonTableContainer");
      this._clearContainer(container);

      var vendorNames = vendors.map(function (v) { return v.name; });

      // Group rows by category
      var grouped = {};
      var uncategorized = [];
      rows.forEach(function (r) {
        if (r.category) {
          if (!grouped[r.category]) grouped[r.category] = [];
          grouped[r.category].push(r);
        } else {
          uncategorized.push(r);
        }
      });

      var renderGroup = function (title, groupRows, targetContainer) {
        if (groupRows.length === 0) return;
        var dest = targetContainer || container;
        var oHeader = new sap.m.Bar({
          contentLeft: [new sap.m.Title({ text: title, level: "H6" }).addStyleClass("sapUiSmallMarginBegin")]
        }).addStyleClass("sapUiHighlight sapUiTinyMarginBottom sapUiTinyMarginTop");
        that._addToContainer(dest, oHeader);

        var oTable = new sap.m.Table({
          growing: false,
          fixedLayout: false,
          backgroundDesign: "Transparent",
          alternateRowColors: true,
          columns: [
            new sap.m.Column({ width: "3rem", header: new sap.m.Text({ text: "#" }) }),
            new sap.m.Column({ width: "12rem", header: new sap.m.Text({ text: "品名" }) }),
            new sap.m.Column({ width: "8rem", header: new sap.m.Text({ text: "規格" }) }),
            new sap.m.Column({ width: "5rem", header: new sap.m.Text({ text: "單位" }) })
          ]
        });

        // Price columns
        vendorNames.forEach(function (vName) {
          oTable.addColumn(new sap.m.Column({
            width: "8rem",
            hAlign: "End",
            header: new sap.m.Text({ text: vName + "\n單價" })
          }));
        });

        groupRows.forEach(function (row) {
          var cells = [
            new sap.m.Text({ text: String(row.idx || "") }),
            new sap.m.Text({ text: row.product || "", wrapping: true }),
            new sap.m.Text({ text: row.spec || "", wrapping: true }),
            new sap.m.Text({ text: row.unit || "" })
          ];
          // Price cells
          vendorNames.forEach(function (vn) {
            var p = row.prices && row.prices[vn];
            cells.push(new sap.m.ObjectStatus({
              text: p ? (p.unitPrice > 0 ? p.unitPrice.toLocaleString() : "—") : "—",
              state: (p && p.isLowest && p.unitPrice > 0) ? "Success" : "None"
            }));
          });
          oTable.addItem(new sap.m.ColumnListItem({ cells: cells }));
        });

        that._addToContainer(dest, oTable);
      };

      // Group by majorCategory then subcategory
      var majorGroups = {};
      rows.forEach(function (r) {
        var maj = r.majorCategory || "其他";
        var cat = r.category || "其他";
        if (!majorGroups[maj]) majorGroups[maj] = {};
        if (!majorGroups[maj][cat]) majorGroups[maj][cat] = [];
        majorGroups[maj][cat].push(r);
      });

      Object.keys(majorGroups).forEach(function (maj) {
        // Major category header
        // Major category as collapsible Panel
        var majorContent = new sap.m.VBox();
        Object.keys(majorGroups[maj]).forEach(function (subcat) {
          renderGroup(subcat.replace(/^.+>\s*/, ""), majorGroups[maj][subcat], majorContent);
        });

        var oMajorPanel = new sap.m.Panel({
          headerText: maj,
          expandable: true,
          expanded: true,
          content: [majorContent]
        }).addStyleClass("sapUiSmallMarginBottom");
        that._addToContainer(container, oMajorPanel);
      });
    },

    // ── Stats ──────────────────────────────────────────────────────────────
    _renderStats: function (vendors, rows) {
      var that = this;
      var container = this.byId("statsContainer");
      this._clearContainer(container);

      var totalItems = rows.length;
      var matchedItems = rows.filter(function (r) { return r.vendorCount >= 2; }).length;
      var uniqueItems = rows.filter(function (r) { return r.vendorCount === 1; }).length;

      var vendorNames = vendors.map(function (v) { return v.name; });
      var lowestCounts = {};
      vendorNames.forEach(function (n) { lowestCounts[n] = 0; });
      rows.forEach(function (row) {
        vendorNames.forEach(function (vn) {
          if (row.prices[vn] && row.prices[vn].isLowest) {
            lowestCounts[vn]++;
          }
        });
      });

      this._addToContainer(container, new sap.m.Text({
        text: "共 " + totalItems + " 個不重複品項 | "
          + matchedItems + " 個多廠商報價 | "
          + uniqueItems + " 個僅單一廠商報價"
      }).addStyleClass("sapUiSmallMarginBottom"));

      vendorNames.forEach(function (vn) {
        var v = vendors.find(function (vendor) { return vendor.name === vn; });
        that._addToContainer(container, new sap.m.ObjectStatus({
          title: vn,
          text: "報價 " + v.itemCount + " 品項 | 最低價 " + lowestCounts[vn] + " 品項 | 總價 "
            + (v.totalAmount > 0 ? v.totalAmount.toLocaleString() + " TWD" : "N/A"),
          state: "None"
        }).addStyleClass("sapUiSmallMarginBottom"));
      });
    },

    // ── Apply Data Transform via AI ────────────────────────────────────────────
    onApplyDataTransform: function () {
      var that = this;
      var compareModel = this.getOwnerComponent().getModel("compareModel");
      var vendors = compareModel.getProperty("/vendors") || [];
      var rows = this._compareData.getProperty("/comparisonRows") || [];
      var userPrompt = this._compareData.getProperty("/userPrompt") || "";
      console.log("Transform: prompt='" + userPrompt + "', rows=" + rows.length);

      if (!userPrompt.trim()) {
        sap.m.MessageToast.show("請先輸入修改指令");
        return;
      }
      if (vendors.length === 0) {
        sap.m.MessageToast.show("無廠商數據");
        return;
      }

      this._compareData.setProperty("/aiLoading", true);
      sap.m.MessageToast.show("AI 正在處理數據修改…");

      fetch("/api/ai-transform", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vendors: vendors, rows: rows, userPrompt: userPrompt })
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          that._compareData.setProperty("/aiLoading", false);
          if (data.error) throw new Error(data.error);

          // Show what changed
          var actions = data.actionsApplied || 0;
          var summary = data.actionsSummary || "";

          // Server already applied changes, update model directly
          var updatedVendors = data.vendors || [];
          compareModel.setProperty("/vendors", updatedVendors);
          that._buildComparison();

          sap.m.MessageBox.success("數據修改已應用（" + actions + " 項操作）" + (summary ? "\n\n" + summary : ""), {
            title: "修改完成"
          });
        })
        .catch(function (err) {
          that._compareData.setProperty("/aiLoading", false);
          sap.m.MessageBox.error("數據修改失敗:\n" + err.message);
        });
    },

    // ── Prompt Suggestions ────────────────────────────────────────────────────
    onPromptSuggestion: function (oEvent) {
      var text = oEvent.getSource().getText();
      var current = this._compareData.getProperty("/userPrompt") || "";
      var sep = current ? "；" : "";
      this._compareData.setProperty("/userPrompt", current + sep + text);
    },

    // ── Routes to analyze (first time) or chat (follow-up) ──────────────────
    onAnalyzeOrChat: function () {
      var sessionId = this._compareData.getProperty("/sessionId");
      var prompt = this._compareData.getProperty("/userPrompt") || "";
      if (sessionId && prompt.trim()) {
        // Use session for follow-up
        this._compareData.setProperty("/chatInput", prompt);
        this.onAiChat();
        this._compareData.setProperty("/userPrompt", "");
      } else {
        this.onAiAnalyze();
      }
    },

    // ── AI Analysis ─────────────────────────────────────────────────────────
    onAiAnalyze: function () {
      var that = this;
      var compareModel = this.getOwnerComponent().getModel("compareModel");
      var vendors = compareModel.getProperty("/vendors") || [];
      var userPrompt = this._compareData.getProperty("/userPrompt") || "";

      if (vendors.length < 2) {
        sap.m.MessageToast.show("至少需要2個廠商才能進行AI分析");
        return;
      }

      this._compareData.setProperty("/aiLoading", true);
      this._compareData.setProperty("/aiHtml", "");

      fetch("/api/ai-analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vendors: vendors, userPrompt: userPrompt })
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          that._compareData.setProperty("/aiLoading", false);
          if (data.error) {
            that._compareData.setProperty("/aiHtml", "<p style='color:red'>分析失敗: " + data.error + "</p>");
            return;
          }
          // Save session for follow-up
          if (data.sessionId) {
            that._compareData.setProperty("/sessionId", data.sessionId);
          }
          var html = that._markdownToHtml(data.analysis);
          that._compareData.setProperty("/aiHtml", html);
        })
        .catch(function (err) {
          that._compareData.setProperty("/aiLoading", false);
          that._compareData.setProperty("/aiHtml", "<p style='color:red'>分析失敗: " + err.message + "</p>");
        });
    },

    // ── AI Chat follow-up using existing session ──────────────────────────────
    onAiChat: function () {
      var that = this;
      var sessionId = this._compareData.getProperty("/sessionId");
      var message = this._compareData.getProperty("/chatInput") || this._compareData.getProperty("/userPrompt") || "";
      if (!sessionId) { sap.m.MessageToast.show("請先執行 AI 分析"); return; }
      if (!message.trim()) { sap.m.MessageToast.show("請輸入問題"); return; }

      this._compareData.setProperty("/aiLoading", true);

      fetch("/api/ai-chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sessionId, message: message })
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          that._compareData.setProperty("/aiLoading", false);
          if (data.error) {
            // Session expired — silently re-run full analysis with the question included
            if (data.error.indexOf("Session") !== -1 || data.error.indexOf("expired") !== -1) {
              that._compareData.setProperty("/sessionId", null);
              that._compareData.setProperty("/userPrompt", message);
              sap.m.MessageToast.show("Session 已過期，正在重新分析…");
              that.onAiAnalyze();
              return;
            }
            throw new Error(data.error);
          }
          var prev = that._compareData.getProperty("/aiHtml") || "";
          var newHtml = "<div style='border:1px solid #0070d2;border-radius:6px;margin:12px 0;overflow:hidden'>" +
            "<div style='background:#0070d2;padding:8px 12px;color:#fff'><strong>追問：</strong>" + message + "</div>" +
            "<div style='background:#f5faff;padding:12px;color:#0a7ea4'>" + that._markdownToHtml(data.answer) + "</div>" +
            "</div>";
          that._compareData.setProperty("/aiHtml", prev + newHtml);
          that._compareData.setProperty("/chatInput", "");
          that._compareData.setProperty("/userPrompt", "");
        })
        .catch(function (err) {
          that._compareData.setProperty("/aiLoading", false);
          sap.m.MessageBox.error("追問失敗:\n" + err.message);
        });
    },

    _markdownToHtml: function (md) {
      if (!md) return "";
      var html = md
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/^#{1,6}\s+(.+)$/gm, "<strong>$1</strong>")
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        .replace(/\n\n/g, "</p><p>")
        .replace(/\n- /g, "<br/>• ")
        .replace(/\n(\d+)\. /g, "<br/>$1. ")
        .replace(/\n/g, "<br/>");
      return "<p>" + html + "</p>";
    }
  });
});
