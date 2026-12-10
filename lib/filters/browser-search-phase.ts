import type {BrowserSearchAction, BrowserSearchPhase} from '../adapters/browser/search-contract.js';

// Roles describe goal conditions, not a page lifecycle. Model inference and
// observed search facts remain outside these protocol rows.
// @table:decisions object=BrowserSearchRole module=browser-search-phase
export const BROWSER_SEARCH_PHASES = [
  {state:'root',fact:'role',op:'composite',capability:'browser.search.root',skillId:'browser.search.root',dependsOn:[],defaultAction:'read',actionRole:'results',obligation:'read',allowedEffects:['browser.read','browser.nativeInputText','browser.nativeSubmit','browser.nativeExpandRange','filesystem.write'],allowsFreshNoop:false},
  {state:'input',fact:'role',op:'atomic',capability:'browser.search.input',skillId:'browser.search.input',dependsOn:[],defaultAction:'input',actionRole:'input',obligation:'input',allowedEffects:['browser.read','browser.nativeInputText','filesystem.write'],allowsFreshNoop:true},
  {state:'submitted',fact:'role',op:'atomic',capability:'browser.search.submitted',skillId:'browser.search.submitted',dependsOn:['input'],defaultAction:'submit',actionRole:'submitted',obligation:'submit',allowedEffects:['browser.read','browser.nativeSubmit','filesystem.write'],allowsFreshNoop:true},
  {state:'results',fact:'role',op:'atomic',capability:'browser.search.results',skillId:'browser.search.results',dependsOn:['submitted'],defaultAction:'read',actionRole:'results',obligation:'read',allowedEffects:['browser.read','browser.nativeExpandRange','filesystem.write'],allowsFreshNoop:false},
] as const;

// The order preserves the enabled-skill and selector order of the consumer.
// @table:decisions object=BrowserSearchAction module=browser-search-phase
export const BROWSER_SEARCH_ACTIONS = [
  {state:'input',fact:'input',op:'dispatch',skillId:'browser.search.input',action:'input',modelHead:'input',applyEffect:'browser.nativeInputText',requiredEffects:['browser.read','browser.nativeInputText','filesystem.write'],allowedEffects:['browser.read','browser.nativeInputText','filesystem.write'],effectClass:'mutating',retry:'never',retryWithoutExpand:'never',expandOnly:false},
  {state:'submitted',fact:'submit',op:'dispatch',skillId:'browser.search.submitted',action:'submit',modelHead:'submit',applyEffect:'browser.nativeSubmit',requiredEffects:['browser.read','browser.nativeSubmit','filesystem.write'],allowedEffects:['browser.read','browser.nativeSubmit','filesystem.write'],effectClass:'mutating',retry:'never',retryWithoutExpand:'never',expandOnly:false},
  {state:'results',fact:'read',op:'dispatch',skillId:'browser.search.results',action:'read',modelHead:'read_or_reobserve',applyEffect:'browser.read',requiredEffects:['browser.read','filesystem.write'],allowedEffects:['browser.read','filesystem.write'],effectClass:'read_only',retry:'completed_no_effect',retryWithoutExpand:'never',expandOnly:false},
  {state:'results',fact:'expand_range',op:'dispatch',skillId:'browser.search.results.expand',action:'expand_range',modelHead:'expand_range',applyEffect:'browser.nativeExpandRange',requiredEffects:['browser.read','browser.nativeExpandRange','filesystem.write'],allowedEffects:['browser.read','browser.nativeExpandRange','filesystem.write'],effectClass:'mutating',retry:'completed_no_effect',retryWithoutExpand:'never',expandOnly:true},
  {state:'results',fact:'noop',op:'noop',skillId:'browser.search.results.noop',action:'noop',modelHead:'NOOP',applyEffect:null,requiredEffects:['browser.read','filesystem.write'],allowedEffects:['browser.read','filesystem.write'],effectClass:'none',retry:'never',retryWithoutExpand:'never',expandOnly:false},
] as const;

// @table:decisions object=BrowserSearchObservation module=browser-search-phase
export const BROWSER_SEARCH_OBLIGATIONS = [
  {state:'input',fact:'observe',op:'input-value',subject:'inputRef',scope:'scopeRef',requiredFacts:['value','editable']},
  {state:'submit',fact:'observe',op:'submitted-query',subject:'submitRef',scope:'scopeRef',requiredFacts:['submittedQuery','submittedRequestRef']},
  {state:'read',fact:'observe',op:'result-content',subject:'collectionRef',scope:'resultScopeRef',requiredFacts:['resultsFor','submittedRequestRef','resultsRequestRef','collection.requestRef','content','batch']},
] as const;

export function browserSearchPhase(phase:BrowserSearchPhase){
  const row=BROWSER_SEARCH_PHASES.find(row=>row.state===phase);
  if(!row)throw new TypeError(`Unknown BrowserSearch phase: ${String(phase)}`);
  return row;
}

export function browserSearchAction(action:BrowserSearchAction|'noop'){
  const row=BROWSER_SEARCH_ACTIONS.find(row=>row.action===action);
  if(!row)throw new TypeError(`Unknown BrowserSearch action: ${String(action)}`);
  return row;
}
