import React, { useState, useRef, useEffect } from 'react';
import { supabase, isSupabaseConfigured } from './lib/supabase';
import { GoogleGenAI } from "@google/genai";
import Tesseract from 'tesseract.js';
import { Camera, AlertCircle, CheckCircle, XCircle, Search, Database, Info, RefreshCw, Image as ImageIcon, Sparkles, ChevronRight, Terminal, Activity } from 'lucide-react';
import { cn } from './lib/utils';

type ScanStatus = 'idle' | 'scanning' | 'processing_ocr' | 'querying_db' | 'success' | 'error';
type DbHealth = 'checking' | 'connected' | 'error' | 'unconfigured';

interface RecallData {
  id: number;
  recallUid: string;
  status: string;
  originalSafetyKoreaData: any;
  processedImages: any;
  imageUrl?: string;
}

interface LogEntry {
  timestamp: string;
  message: string;
  type: 'info' | 'success' | 'error' | 'ai';
}

export default function App() {
  const [activeTab, setActiveTab] = useState<'scanner' | 'setup'>('scanner');
  const [status, setStatus] = useState<ScanStatus>('idle');
  const [dbHealth, setDbHealth] = useState<DbHealth>('checking');
  const [progress, setProgress] = useState(0);
  const [ocrText, setOcrText] = useState('');
  const [extractedCodes, setExtractedCodes] = useState<string[]>([]);
  const [productResult, setProductResult] = useState<RecallData | null>(null);
  const [candidates, setCandidates] = useState<RecallData[]>([]);
  const [errorMessage, setErrorMessage] = useState('');
  const [logs, setLogs] = useState<LogEntry[]>([]);
  
  // Storage 버킷 이름
  const [storageBucket] = useState('images'); 
  
  const fileInputRef = useRef<HTMLInputElement>(null);
  const logEndRef = useRef<HTMLDivElement>(null);

  // 로그 추가 함수
  const addLog = (message: string, type: LogEntry['type'] = 'info') => {
    const entry: LogEntry = {
      timestamp: new Date().toLocaleTimeString(),
      message,
      type
    };
    setLogs(prev => [...prev, entry]);
    console.log(`[${entry.timestamp}] ${message}`);
  };

  const checkDbHealth = async () => {
    if (!isSupabaseConfigured || !supabase) {
      setDbHealth('unconfigured');
      addLog("Supabase 환경 변수가 설정되지 않았습니다.", "error");
      return;
    }
    setDbHealth('checking');
    try {
      const { error } = await supabase.from('recalls_oecd_staging').select('id').limit(1);
      if (error) {
        setDbHealth('error');
        addLog(`DB 연결 오류: ${error.message}`, "error");
      } else {
        setDbHealth('connected');
        addLog("Supabase DB 연결 상태 정상 (recalls_oecd_staging)", "success");
      }
    } catch (err: any) {
      setDbHealth('error');
      addLog(`DB 연결 예외 발생: ${err.message}`, "error");
    }
  };

  useEffect(() => {
    checkDbHealth();
  }, []);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  // Gemini AI 분석 함수
  const analyzeImageWithAI = async (base64Image: string) => {
    addLog("Gemini AI 분석 시작...", "ai");
    try {
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });
      const response = await ai.models.generateContent({
        model: "gemini-2.0-flash-lite",
        contents: [
          {
            parts: [
              {
                inlineData: {
                  mimeType: "image/jpeg",
                  data: base64Image.split(',')[1]
                }
              },
              {
                text: `이 이미지는 제품의 인증 라벨입니다. 다음 정보를 JSON 형식으로 추출해주세요:
                1. "certificationNumbers": [KC 인증번호, 신고번호 등 모든 고유 번호 리스트]
                2. "modelNames": [모델명, 바코드 번호 등 리스트]
                3. "productName": "제품명"
                4. "manufacturer": "제조사/수입사"
                
                주의:
                - 'CB015R0771-1006A'와 같이 하이픈이 포함된 번호를 정확하게 찾아주세요.
                - 숫자 0과 알파벳 O를 문맥에 맞게 구분해주세요.
                - 번호가 확실하지 않다면 가능한 후보들을 모두 포함시켜주세요.`
              }
            ]
          }
        ],
        config: {
          responseMimeType: "application/json"
        }
      });

      const text = response.text;
      addLog(`AI 응답 수신 완료 (${text.length}자)`, "ai");
      const result = JSON.parse(text || '{}');
      return result;
    } catch (err: any) {
      addLog(`AI 분석 실패: ${err.message}`, "error");
      return null;
    }
  };

  const handleImageCapture = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    resetState();
    addLog(`이미지 선택됨: ${file.name} (${(file.size / 1024).toFixed(1)}KB)`);
    setStatus('processing_ocr');

    try {
      // 1. Convert to Base64 for Gemini
      addLog("이미지 데이터 변환 중...");
      const reader = new FileReader();
      const base64Promise = new Promise<string>((resolve) => {
        reader.onload = () => resolve(reader.result as string);
        reader.readAsDataURL(file);
      });
      const base64Image = await base64Promise;

      // 2. Run Smart AI Analysis (Gemini)
      setProgress(30);
      const aiResult = await analyzeImageWithAI(base64Image);
      
      let codesToSearch: string[] = [];
      
      if (aiResult) {
        const { certificationNumbers = [], modelNames = [] } = aiResult;
        codesToSearch = Array.from(new Set([...certificationNumbers, ...modelNames])).map(c => String(c).toUpperCase().trim());
        setExtractedCodes(codesToSearch);
        addLog(`AI 추출 번호: ${codesToSearch.join(', ')}`, "success");
        setOcrText(`AI 분석 결과:\n제품명: ${aiResult.productName}\n제조사: ${aiResult.manufacturer}\n추출된 번호: ${codesToSearch.join(', ')}`);
      }

      // 3. Fallback to Tesseract if AI fails or finds nothing
      if (codesToSearch.length === 0) {
        addLog("AI 추출 결과 없음, Tesseract OCR 실행...", "info");
        const { data: { text } } = await Tesseract.recognize(
          file,
          'kor+eng',
          { logger: (m) => { if (m.status === 'recognizing text') setProgress(Math.round(m.progress * 100)); } }
        );
        // KC 인증번호: 하이픈 포함 패턴 (예: CB015R0771-1006A)
        const kcRegex = /[A-Z]{2,4}[0-9]{3,8}[A-Z0-9]*-[A-Z0-9]{4,10}/gi;
        // 모델명: 영문자와 숫자 혼합 8자 이상 (순수 숫자만인 날짜/바코드 제외)
        const modelRegex = /(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*[0-9])[A-Z0-9]{8,20}/gi;
        const matches = [...(text.match(kcRegex) || []), ...(text.match(modelRegex) || [])];
        codesToSearch = Array.from(new Set(matches.map(c => c.toUpperCase().trim())));
        setExtractedCodes(codesToSearch);
        addLog(`OCR 추출 번호: ${codesToSearch.join(', ')}`);
        setOcrText(text);
      }

      if (codesToSearch.length === 0) {
        addLog("추출된 번호가 없습니다.", "error");
        setStatus('error');
        setErrorMessage('인증번호나 모델명 형식을 찾을 수 없습니다. 라벨의 글자가 잘 보이도록 다시 촬영해주세요.');
        return;
      }

      // 4. Query Supabase DB
      if (!isSupabaseConfigured || !supabase) {
        addLog("Supabase 미설정", "error");
        setStatus('error');
        setErrorMessage('Supabase가 설정되지 않았습니다.');
        return;
      }

      setStatus('querying_db');
      addLog("DB 조회 시작...");
      
      // Step 4-1: Exact Match (Multiple results allowed)
      const searchBatch = codesToSearch.slice(0, 15);
      addLog(`검색 대상: ${searchBatch.join(' | ')}`);
      
      let { data: exactData, error: exactError } = await supabase
        .from('recalls_oecd_staging')
        .select('*')
        .in('recallUid', searchBatch)
        .limit(10);

      if (exactError) addLog(`DB 조회 에러: ${exactError.message}`, "error");
      
      let allResults: RecallData[] = exactData || [];
      addLog(`정확 일치 결과: ${allResults.length}건`);

      // Step 4-2: ILIKE Match (If exact match is low or empty)
      if (allResults.length < 3) {
        const validCodes = searchBatch.filter(c => c.length >= 6);
        if (validCodes.length > 0) {
          addLog("부분 일치(ILIKE) 검색 시도...");
          const ilikeConditions = validCodes.map(code => `recallUid.ilike.%${code}%`).join(',');
          const { data: fuzzyData } = await supabase
            .from('recalls_oecd_staging')
            .select('*')
            .or(ilikeConditions)
            .limit(10);
          
          if (fuzzyData) {
            // 중복 제거하며 추가
            const existingIds = new Set(allResults.map(r => r.id));
            fuzzyData.forEach(r => {
              if (!existingIds.has(r.id)) allResults.push(r);
            });
            addLog(`부분 일치 포함 총 결과: ${allResults.length}건`);
          }
        }
      }

      if (allResults.length === 0) {
        addLog("DB 검색 결과 없음", "error");
        setStatus('error');
        setErrorMessage(`인식된 번호(${codesToSearch[0]} 등)에 대한 리콜 정보가 없습니다.`);
        return;
      }

      // 5. Process Results
      addLog("결과 처리 중...");
      const processedResults = await Promise.all(allResults.map(async (item) => {
        const { data: publicUrlData } = supabase.storage
          .from(storageBucket)
          .getPublicUrl(String(item.id));
        return { ...item, imageUrl: publicUrlData?.publicUrl };
      }));

      if (processedResults.length === 1) {
        addLog("단일 결과 발견", "success");
        setProductResult(processedResults[0]);
      } else {
        addLog(`${processedResults.length}개의 후보 발견`, "info");
        setCandidates(processedResults);
      }
      
      setProgress(100);
      setStatus('success');

    } catch (err: any) {
      addLog(`치명적 오류: ${err.message}`, "error");
      console.error(err);
      setStatus('error');
      setErrorMessage(err.message || '오류가 발생했습니다.');
    }
  };

  const resetState = () => {
    setStatus('idle');
    setProgress(0);
    setOcrText('');
    setExtractedCodes([]);
    setProductResult(null);
    setCandidates([]);
    setErrorMessage('');
    addLog("상태 초기화");
  };

  const getSafeValue = (json: any, keys: string[]) => {
    if (!json) return '정보 없음';
    for (const key of keys) {
      if (json[key] != null && json[key] !== '') return String(json[key]);
    }
    return '정보 없음';
  };

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900 font-sans flex flex-col">
      <header className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-md mx-auto px-4 h-14 flex items-center justify-between">
          <div className="flex items-center gap-2 text-emerald-600">
            <Sparkles className="w-5 h-5 fill-emerald-100" />
            <h1 className="font-bold text-lg tracking-tight flex items-center gap-2">
              KC SafeCheck AI
              <div className="flex items-center" title={`DB Status: ${dbHealth}`}>
                <span className={cn(
                  "h-2 w-2 rounded-full",
                  dbHealth === 'connected' ? "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.8)]" :
                  dbHealth === 'checking' ? "bg-amber-400 animate-pulse" :
                  dbHealth === 'error' ? "bg-red-500" : "bg-gray-300"
                )} />
              </div>
            </h1>
          </div>
          <div className="flex gap-1 bg-gray-100 p-1 rounded-lg">
            <button onClick={() => setActiveTab('scanner')} className={cn("px-3 py-1 text-sm font-medium rounded-md transition-colors", activeTab === 'scanner' ? "bg-white shadow-sm text-gray-900" : "text-gray-500")}>스캐너</button>
            <button onClick={() => setActiveTab('setup')} className={cn("px-3 py-1 text-sm font-medium rounded-md transition-colors", activeTab === 'setup' ? "bg-white shadow-sm text-gray-900" : "text-gray-500")}>설정</button>
          </div>
        </div>
      </header>

      <main className="max-w-md mx-auto p-4 flex-1 w-full">
        {activeTab === 'scanner' ? (
          <div className="space-y-6">
            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
              <div className="w-20 h-20 bg-emerald-50 rounded-full flex items-center justify-center mx-auto mb-4 relative">
                <Camera className="w-10 h-10 text-emerald-600" />
                <div className="absolute -top-1 -right-1 bg-emerald-500 text-white p-1.5 rounded-full shadow-lg">
                  <Sparkles className="w-4 h-4" />
                </div>
              </div>
              <h2 className="text-xl font-semibold mb-2">AI 스마트 스캔</h2>
              <p className="text-sm text-gray-500 mb-6">
                카메라로 촬영하거나 사진첩에서 제품 라벨을 선택해주세요. AI가 정보를 분석합니다.
              </p>

              <input
                type="file"
                accept="image/*"
                className="hidden"
                ref={fileInputRef}
                onChange={handleImageCapture}
              />
              
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={status === 'processing_ocr' || status === 'querying_db'}
                className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-4 px-4 rounded-2xl flex items-center justify-center gap-3 transition-all shadow-lg shadow-emerald-100 disabled:opacity-50"
              >
                <ImageIcon className="w-5 h-5" />
                사진 선택 / 촬영하기
              </button>
            </div>

            {status !== 'idle' && (
              <div className="space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-500">
                {(status === 'processing_ocr' || status === 'querying_db') && (
                  <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
                    <RefreshCw className="w-8 h-8 text-emerald-600 animate-spin mx-auto mb-4" />
                    <h3 className="font-medium text-gray-900">
                      {status === 'processing_ocr' ? 'Gemini AI가 이미지를 분석 중...' : 'OECD 리콜 DB 조회 중...'}
                    </h3>
                    <div className="mt-4 w-full bg-gray-100 rounded-full h-2 overflow-hidden">
                      <div className="bg-emerald-500 h-full transition-all duration-300" style={{ width: `${progress}%` }} />
                    </div>
                  </div>
                )}

                {status === 'error' && (
                  <div className="bg-red-50 border border-red-100 rounded-2xl p-6 text-center">
                    <XCircle className="w-12 h-12 text-red-500 mx-auto mb-3" />
                    <h3 className="font-bold text-red-900 mb-2">조회 결과 없음</h3>
                    <p className="text-sm text-red-700">{errorMessage}</p>
                    <button onClick={resetState} className="mt-4 text-sm font-medium text-red-600">다시 시도하기</button>
                  </div>
                )}

                {status === 'success' && (
                  <div className="space-y-4">
                    {/* 단일 결과 표시 */}
                    {productResult && (
                      <div className="bg-red-50 border border-red-100 rounded-2xl p-6">
                        <div className="flex items-center gap-3 mb-4">
                          <AlertCircle className="w-8 h-8 text-red-600" />
                          <div>
                            <h3 className="font-bold text-lg text-red-900">리콜 대상 제품 발견!</h3>
                            <p className="text-xs text-red-700">UID: {productResult.recallUid}</p>
                          </div>
                        </div>

                        <div className="bg-white rounded-xl overflow-hidden shadow-sm border border-red-100">
                          {productResult.imageUrl && (
                            <div className="w-full h-56 bg-gray-100 relative flex items-center justify-center overflow-hidden">
                              <img src={productResult.imageUrl} alt="Product" className="object-contain w-full h-full" />
                            </div>
                          )}
                          <div className="p-4 space-y-3">
                            <div><p className="text-xs text-gray-500">제품명</p><p className="font-medium">{getSafeValue(productResult.originalSafetyKoreaData, ['prdtNm', 'productName'])}</p></div>
                            <div><p className="text-xs text-gray-500">제조사</p><p className="font-medium">{getSafeValue(productResult.originalSafetyKoreaData, ['entrpsNm', 'manufacturer'])}</p></div>
                            <div className="pt-2 border-t border-gray-100"><p className="text-xs text-red-500 font-medium">리콜 사유</p><p className="text-sm text-red-700 mt-1">{getSafeValue(productResult.originalSafetyKoreaData, ['recallReason', 'reason'])}</p></div>
                          </div>
                        </div>
                        <button onClick={() => setProductResult(null)} className="mt-4 w-full py-2 text-sm text-gray-500 hover:text-gray-700 font-medium">목록으로 돌아가기</button>
                      </div>
                    )}

                    {/* 후보 목록 표시 */}
                    {!productResult && candidates.length > 0 && (
                      <div className="space-y-3">
                        <div className="flex items-center justify-between px-1">
                          <h3 className="font-bold text-gray-900">검색 결과 ({candidates.length})</h3>
                          <span className="text-xs text-gray-500 italic">가장 유사한 제품을 선택하세요</span>
                        </div>
                        {candidates.map((item) => (
                          <button
                            key={item.id}
                            onClick={() => setProductResult(item)}
                            className="w-full bg-white border border-gray-100 rounded-xl p-3 flex gap-3 text-left hover:border-emerald-200 transition-colors shadow-sm"
                          >
                            <div className="w-16 h-16 bg-gray-50 rounded-lg overflow-hidden flex-shrink-0 border border-gray-100">
                              {item.imageUrl ? (
                                <img src={item.imageUrl} alt="" className="w-full h-full object-cover" />
                              ) : (
                                <ImageIcon className="w-full h-full p-4 text-gray-300" />
                              )}
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="text-xs font-bold text-red-600 mb-0.5">{item.recallUid}</p>
                              <p className="text-sm font-semibold text-gray-900 truncate">
                                {getSafeValue(item.originalSafetyKoreaData, ['prdtNm', 'productName'])}
                              </p>
                              <p className="text-xs text-gray-500 truncate">
                                {getSafeValue(item.originalSafetyKoreaData, ['entrpsNm', 'manufacturer'])}
                              </p>
                            </div>
                            <ChevronRight className="w-5 h-5 text-gray-300 self-center" />
                          </button>
                        ))}
                        <button onClick={resetState} className="w-full py-3 text-sm font-medium text-gray-500">다시 스캔하기</button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 디버그 로그 섹션 */}
            <div className="mt-8 bg-gray-900 rounded-2xl overflow-hidden shadow-xl border border-gray-800">
              <div className="px-4 py-2 bg-gray-800 flex items-center justify-between">
                <div className="flex items-center gap-2 text-gray-300">
                  <Terminal className="w-4 h-4" />
                  <span className="text-xs font-mono font-bold uppercase tracking-wider">Debug System Log</span>
                </div>
                <button onClick={() => setLogs([])} className="text-[10px] text-gray-500 hover:text-gray-300 uppercase font-bold">Clear</button>
              </div>
              <div className="p-4 max-h-60 overflow-y-auto font-mono text-[10px] space-y-1.5 leading-relaxed">
                {logs.length === 0 ? (
                  <p className="text-gray-600 italic">No logs yet. Start a scan to see process details...</p>
                ) : (
                  logs.map((log, i) => (
                    <div key={i} className="flex gap-2">
                      <span className="text-gray-600 shrink-0">[{log.timestamp}]</span>
                      <span className={cn(
                        "break-all",
                        log.type === 'error' ? "text-red-400" : 
                        log.type === 'success' ? "text-emerald-400" : 
                        log.type === 'ai' ? "text-purple-400" : "text-gray-300"
                      )}>
                        {log.message}
                      </span>
                    </div>
                  ))
                )}
                <div ref={logEndRef} />
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-6 animate-in fade-in duration-300">
            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 space-y-4">
              <h2 className="text-lg font-bold flex items-center gap-2"><Database className="w-5 h-5 text-indigo-500" /> DB 연결 상태</h2>
              <div className="flex items-center justify-between p-3 bg-gray-50 rounded-xl border border-gray-200">
                <div className="flex items-center gap-3">
                  <span className={cn(
                    "h-3 w-3 rounded-full",
                    dbHealth === 'connected' ? "bg-emerald-500" :
                    dbHealth === 'checking' ? "bg-amber-400 animate-pulse" :
                    dbHealth === 'error' ? "bg-red-500" : "bg-gray-300"
                  )} />
                  <span className="text-sm font-medium text-gray-700">
                    {dbHealth === 'connected' ? '정상 연결됨 (recalls_oecd_staging)' :
                     dbHealth === 'checking' ? '연결 확인 중...' :
                     dbHealth === 'error' ? '연결 오류 (로그 확인)' : '미설정'}
                  </span>
                </div>
                <button onClick={checkDbHealth} className="text-xs font-medium text-indigo-600 hover:text-indigo-800 flex items-center gap-1">
                  <RefreshCw className={cn("w-3 h-3", dbHealth === 'checking' && "animate-spin")} />
                  다시 확인
                </button>
              </div>
            </div>

            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 space-y-4">
              <h2 className="text-lg font-bold flex items-center gap-2"><Sparkles className="w-5 h-5 text-emerald-500" /> AI 시스템 정보</h2>
              <div className="space-y-3 text-sm text-gray-600">
                <p><strong>모델:</strong> Gemini 2.0 Flash Lite</p>
                <p><strong>API Key:</strong> AI Studio 환경에서 자동 관리됩니다.</p>
                <p><strong>기능:</strong> 이미지 인식, 오타 보정, 제품 정보 자동 추출</p>
                <div className="bg-emerald-50 p-4 rounded-xl text-emerald-800 text-xs">
                  사진첩에서 저장된 이미지를 불러와도 AI가 정확하게 분석하여 리콜 여부를 확인합니다.
                </div>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
